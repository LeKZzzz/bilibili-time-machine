/**
 * 搜索结果跨页补齐的运行时控制器。
 *
 * 搜索页在响应进入页面前就被过滤，导致某些页可见结果稀疏。控制器会：
 * 1. 缓存页面原生搜索响应（按页，只保留条目 id 与载荷引用）；
 * 2. 当前页可见数低于原页容量一半时，后台请求后续最多两页；
 * 3. 用纯核心 `planSearchReflow` 合并、按 BV 号去重并按原页容量重新分配；
 * 4. 更新当前页的搜索状态，并对后续原生响应返回已重排的结果；
 * 5. 后续页自然排除已经前移到前面页的视频。
 *
 * 任何原生请求或数据结构异常都安全退回现有的逐页过滤：不抛错、不改写 WBI 签名 URL。
 */
import { classifyVideo } from '../core/video';
import {
  SEARCH_PAGE_PROBE_LIMIT,
  SEARCH_PAGE_SIZE_FALLBACK,
  needsRepagination,
  normalizeSearchResultRecord,
  planSearchReflow,
  replaceSearchPayloadItems,
  searchItemId,
  type SearchItemInput,
  type SearchPageSnapshot,
  type SearchReflowPlan,
} from '../core/search-repagination';
import type { FilterConfig } from '../core/types';
import { devLog } from '../core/dev-log';
import { filterVideoPayloadDetailed } from '../page/network-hook';

export interface SearchRepaginationOptions {
  document?: Document;
  target?: Window;
  /** 读取原页容量；返回 null 时使用原生载荷条目数，再回退 30。 */
  readPageSize?: (documentRef: Document) => number | null;
  /** 读取已知总页数；null 表示未知。 */
  readPageCount?: (documentRef: Document) => number | null;
  /**
   * 请求补页数据。测试可直接提供载荷，或通过 transformVideo 模拟已捕获的响应。
   */
  requestPage?: (page: number) => Promise<unknown>;
  onNotice?: (reason: 'repagination-failed') => void;
  now?: () => number;
}

export interface SearchRepaginationHandle {
  /** 配置变更后更新内部配置；关闭或未设置截止时间时完全旁路。 */
  apply(config: FilterConfig): void;
  /**
   * 网络 Hook 的统一委托入口：缓存原生载荷，并在需要时返回当前页重排后的结果；
   * 返回 `undefined` 表示沿用现有逐页过滤。
   */
  transformVideo(url: string, payload: unknown, config: FilterConfig): unknown | undefined;
  destroy(): void;
}

interface RepaginationRegion {
  /** 稀疏页，也是重新分配的起始页。 */
  anchorPage: number;
  /** 已扫描到的最后一页。 */
  endPage: number;
  planned: boolean;
}

interface RepaginationState {
  key: string;
  regions: RepaginationRegion[];
}

interface SearchResultCache {
  itemsByPage: Map<number, SearchItemInput[]>;
  rawById: Map<string, unknown>;
  observedPages: number | null;
  probing: boolean;
}

const CONTROLLER_KEY = '__bilibiliTimeFilterSearchRepaginationController';
const MAX_REGIONS = 4;
const SIGNATURE_SEARCH_PARAMS = new Set([
  'w_rid', 'wts', 'token', 'dm_img_list', 'dm_img_str', 'dm_cover_img_str', 'dm_img_inter',
]);
const TRANSIENT_SEARCH_PARAMS = new Set([
  'page', 'pn', 'o', 'page_size', ...SIGNATURE_SEARCH_PARAMS,
  'dynamic_offset', 'web_roll_page', 'spm_id_from', 'from_source', 'search_source', 'trackid',
  '__refresh__', '_extra', 'context', 'highlight', 'single_column', 'platform', 'search_type',
  // 页面访问标识及实测 API 请求元数据不改变视频筛选条件。
  'vt', 'ad_resource', 'from_spmid', 'web_location', 'source_tag', 'qv_id', 'gaia_vtoken',
  'x-bili-device-req-json', 'x-bili-locale-json',
]);
// B站视频搜索接口会显式发送这些无筛选效果的默认条件。
const DEFAULT_SEARCH_PARAMS: Record<string, string> = {
  keyword: '',
  order: 'totalrank',
  order_sort: '0',
  duration: '0',
  tids: '0',
  tids_1: '0',
  tids_2: '0',
  user_type: '0',
  copy_right: '0',
  category_id: '0',
  pubtime_begin_s: '0',
  pubtime_end_s: '0',
};

function toPositiveInt(value: unknown): number | null {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : null;
}

/** 从搜索响应中提取条目数组、页码和总页数；兼容常见包装。 */
export function collectSearchPayload(payload: unknown): { items: unknown[]; page: number | null; numPages: number | null } {
  if (!payload || typeof payload !== 'object') return { items: [], page: null, numPages: null };
  const root = payload as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;
  if (Array.isArray(data.result)) {
    const videoGroup = data.result.find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const candidate = entry as Record<string, unknown>;
      return candidate.result_type === 'video' && Array.isArray(candidate.data);
    }) as Record<string, unknown> | undefined;
    if (videoGroup) {
      return {
        items: videoGroup.data as unknown[],
        page: toPositiveInt(data.page ?? data.pn),
        numPages: toPositiveInt(data.numPages ?? data.num_pages ?? data.total_pages),
      };
    }
  }
  for (const key of ['result', 'list', 'items', 'archives']) {
    if (Array.isArray(data[key])) {
      return {
        items: data[key] as unknown[],
        page: toPositiveInt(data.page ?? data.pn),
        numPages: toPositiveInt(data.numPages ?? data.num_pages ?? data.total_pages),
      };
    }
  }
  return { items: [], page: null, numPages: null };
}

function stableSearchQuery(params: URLSearchParams): string {
  const entries = Array.from(params.entries())
    .filter(([name, value]) => {
      if (TRANSIENT_SEARCH_PARAMS.has(name)) return false;
      // 仅已知筛选项的空值和默认值等同省略；未知参数（含空值）仍参与隔离。
      return !Object.hasOwn(DEFAULT_SEARCH_PARAMS, name) || (value !== '' && value !== DEFAULT_SEARCH_PARAMS[name]);
    })
    .sort(([nameA, valueA], [nameB, valueB]) => nameA.localeCompare(nameB) || valueA.localeCompare(valueB));
  return new URLSearchParams(entries).toString();
}

function isVideoSearchType(params: URLSearchParams): boolean {
  return params.getAll('search_type').every((value) => value === 'video');
}

/** 从当前搜索页 URL 读取页码、关键字、稳定键和原始 page 参数。 */
export function readSearchLocation(location: Location): { page: number; keyword: string; key: string; pageParam: string } {
  const params = new URLSearchParams(location.search);
  const page = toPositiveInt(params.get('page')) ?? 1;
  const keyword = params.get('keyword') ?? '';
  return {
    page,
    keyword,
    key: `${location.host}${location.pathname}|${stableSearchQuery(params)}`,
    pageParam: params.get('page') ?? '',
  };
}

function readSearchRequest(url: string, pageLocation: Location): { page: number; key: string } | null {
  try {
    const request = new URL(url, pageLocation.href);
    const requestParams = request.searchParams;
    const pageParams = new URLSearchParams(pageLocation.search);
    if (!/(?:^|\/)(?:wbi\/)?search\/(?:type|all\/v2)(?:\/|$)/i.test(request.pathname)
      || !(request.hostname === 'bilibili.com' || request.hostname.endsWith('.bilibili.com'))
      || !isVideoSearchType(requestParams)
      || !isVideoSearchType(pageParams)
      || stableSearchQuery(requestParams) !== stableSearchQuery(pageParams)) return null;
    return {
      page: toPositiveInt(requestParams.get('page') ?? requestParams.get('pn')) ?? 1,
      key: readSearchLocation(pageLocation).key,
    };
  } catch {
    return null;
  }
}

function extractItems(payload: unknown, page: number): { items: SearchItemInput[]; raw: unknown[] } {
  const { items } = collectSearchPayload(payload);
  const mapped = items.map((item, index) => {
    const record = normalizeSearchResultRecord(item);
    return {
      item,
      entry: { id: searchItemId(record, page * 100000 + index), record, filterable: record !== null } satisfies SearchItemInput,
    };
  });
  return { items: mapped.map(({ entry }) => entry), raw: mapped.map(({ item }) => item) };
}

const PAGE_SIZE_ATTR = 'data-search-reflow-page-size';
const PAGE_COUNT_ATTR = 'data-search-reflow-page-count';

function readPageSize(documentRef: Document): number | null {
  return toPositiveInt(documentRef.documentElement?.getAttribute(PAGE_SIZE_ATTR));
}

function readPageCount(documentRef: Document): number | null {
  return toPositiveInt(documentRef.documentElement?.getAttribute(PAGE_COUNT_ATTR));
}

interface SearchStore {
  searchAllResponse?: unknown;
  searchTypeResponse?: unknown;
}

function readSearchStores(documentRef: Document | undefined) {
  const app = documentRef?.getElementById('app') as (HTMLElement & {
    __vue_app__?: { config: { globalProperties: { $pinia?: { _s: Map<string, SearchStore> } } } };
  }) | null;
  return app?.__vue_app__?.config.globalProperties.$pinia?._s;
}

export function searchProbeUrl(location: Location, page: number, pageSize: number): URL {
  const url = new URL('https://api.bilibili.com/x/web-interface/search/type');
  url.search = stableSearchQuery(new URLSearchParams(location.search));
  url.searchParams.set('search_type', 'video');
  url.searchParams.set('page', String(page));
  url.searchParams.set('page_size', String(pageSize));
  return url;
}

export function createSearchRepagination(options: SearchRepaginationOptions = {}): SearchRepaginationHandle {
  const documentRef = options.document ?? (typeof document !== 'undefined' ? document : undefined);
  const target = options.target ?? documentRef?.defaultView ?? (typeof window !== 'undefined' ? window : undefined);
  const notify = options.onNotice ?? (() => undefined);
  const now = options.now ?? (() => Date.now());
  const readPageSizeFn = options.readPageSize ?? readPageSize;
  const readPageCountFn = options.readPageCount ?? readPageCount;
  const stateMap = new Map<string, RepaginationState>();
  let currentCacheKey: string | null = null;
  let currentCache: SearchResultCache | null = null;
  let config: FilterConfig = { cutoffMinute: null, enabled: false, supplementBudget: 20, debug: false };
  let destroyed = false;
  let initialObserver: MutationObserver | undefined;
  let nativeResult: { key: string; page: number; payload: unknown; capacity: number } | undefined;
  const fetchPage = target?.fetch?.bind(target);

  const location = (): Location | null => target?.location ?? null;

  const isSearchRoute = (): boolean => {
    const loc = location();
    if (!loc) return false;
    return loc.hostname === 'search.bilibili.com' || loc.pathname === '/all' || loc.pathname.startsWith('/search');
  };

  const activateCache = (key: string): SearchResultCache => {
    if (currentCacheKey === key && currentCache) return currentCache;
    currentCacheKey = key;
    currentCache = { itemsByPage: new Map(), rawById: new Map(), observedPages: null, probing: false };
    stateMap.clear();
    return currentCache;
  };

  const isCurrentSearch = (key: string, cache?: SearchResultCache): boolean => {
    const loc = location();
    return Boolean(loc && currentCacheKey === key && (!cache || currentCache === cache) && readSearchLocation(loc).key === key);
  };

  const activeCache = (): SearchResultCache => currentCache!;

  const capacity = (): number => {
    const fromDom = readPageSizeFn(documentRef as Document);
    if (fromDom) return fromDom;
    let observed = 0;
    for (const items of activeCache().itemsByPage.values()) observed = Math.max(observed, items.length);
    return observed > 0 ? observed : SEARCH_PAGE_SIZE_FALLBACK;
  };

  const countVisible = (items: readonly SearchItemInput[]): number => {
    let count = 0;
    for (const item of items) {
      if (item.filterable === false || (item.record && classifyVideo(item.record, config.cutoffMinute, { enabled: true, nowSeconds: now() / 1000 }).visible)) {
        count += 1;
      }
    }
    return count;
  };

  const storePayload = (page: number, payload: unknown): void => {
    const cache = activeCache();
    const meta = collectSearchPayload(payload);
    const { items, raw } = extractItems(payload, page);
    if (meta.numPages !== null) cache.observedPages = cache.observedPages === null ? meta.numPages : Math.max(cache.observedPages, meta.numPages);
    if (cache.itemsByPage.has(page)) return;
    cache.itemsByPage.set(page, items);
    items.forEach((entry, index) => {
      // 去重时保留首次出现的原始条目，避免后续页覆盖前页的载荷引用。
      if (!cache.rawById.has(entry.id)) cache.rawById.set(entry.id, raw[index]);
    });
  };

  const buildSnapshots = (startPage: number, endPage: number): SearchPageSnapshot[] => {
    const cache = activeCache();
    const snapshots: SearchPageSnapshot[] = [];
    for (let page = startPage; page <= endPage; page += 1) {
      const items = cache.itemsByPage.get(page);
      if (items) snapshots.push({ page, items });
    }
    return snapshots;
  };

  const buildPlan = (anchorPage: number, endPage: number, cap: number, preservePages = false): SearchReflowPlan => planSearchReflow(
    buildSnapshots(anchorPage, endPage),
    {
      cutoff: config.cutoffMinute,
      enabled: true,
      nowSeconds: now() / 1000,
      originalPage: anchorPage,
      endPage,
      capacity: cap,
      preservePages,
    },
  );

  const slicePayload = (payload: unknown, ids: readonly string[]): unknown => {
    const cache = activeCache();
    const selected = ids.map((id) => cache.rawById.get(id)).filter((item): item is unknown => item !== undefined);
    return replaceSearchPayloadItems(payload, selected);
  };

  /** 重排后最后一页的可见数，用于判断是否还需继续探测。 */
  const lastAllocatedCount = (plan: SearchReflowPlan): number => {
    const lastKey = Array.from(plan.pages.keys()).sort((a, b) => b - a)[0];
    return lastKey === undefined ? 0 : (plan.pages.get(lastKey)?.length ?? 0);
  };

  const publish = (result: NonNullable<typeof nativeResult>, payload: unknown): void => {
    const loc = location();
    if (!loc) return;
    const { key, page } = readSearchLocation(loc);
    if (result.key !== key || result.page !== page) return;
    const stores = readSearchStores(documentRef);
    const data = (payload as { data?: unknown }).data;
    const items = (result.payload as { data?: { result?: Array<{ result_type?: string }> } }).data?.result;
    const grouped = Array.isArray(items) && items.some((item) => item?.result_type === 'video');
    const store = stores?.get(grouped ? 'searchResponse' : 'searchTypeResponse');
    if (store && data) {
      if (grouped) store.searchAllResponse = data;
      else store.searchTypeResponse = data;
    }
  };

  const requestPage = async (page: number, cap: number): Promise<unknown> => {
    if (options.requestPage) return options.requestPage(page);
    const loc = location();
    if (!fetchPage || !loc) return false;
    const response = await fetchPage(searchProbeUrl(loc, page, cap), {
      credentials: 'include',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const payload = await response.json() as { code?: number };
    return payload?.code === 0 ? payload : false;
  };

  const regionFor = (state: RepaginationState, page: number): RepaginationRegion | undefined =>
    state.regions.find((region) => page >= region.anchorPage && page <= region.endPage);

  const runProbe = async (anchorPage: number, key: string, cache: SearchResultCache): Promise<void> => {
    if (cache.probing || destroyed || !isCurrentSearch(key, cache)) return;
    cache.probing = true;
    try {
      const totalKnown = readPageCountFn(documentRef as Document) ?? cache.observedPages;
      const cap = capacity();
      const state = stateMap.get(key) ?? { key, regions: [] };
      let lastPage = anchorPage;
      let probed = 0;
      let confirmedEnd = false;
      const half = Math.ceil(cap / 2);
      while (probed < SEARCH_PAGE_PROBE_LIMIT && !confirmedEnd && !destroyed && isCurrentSearch(key, cache)) {
        // 判断是否还需要继续：首个稀疏页看原页可见数；后续页看重排后最后一页
        // 是否低于半页（“中间页尽量至少半页，确认无更多结果时末页可不足半页”）。
        const needsMore = lastPage === anchorPage
          ? needsRepagination(countVisible(activeCache().itemsByPage.get(anchorPage) ?? []), cap)
          : lastAllocatedCount(buildPlan(anchorPage, lastPage, cap)) < half;
        if (!needsMore) break;
        const nextPage = lastPage + 1;
        if (totalKnown !== null && nextPage > totalKnown) { confirmedEnd = true; break; }
        const result = activeCache().itemsByPage.has(nextPage) || await requestPage(nextPage, cap);
        if (destroyed || !isCurrentSearch(key, cache)) return;
        if (result && typeof result === 'object' && collectSearchPayload(result).page === nextPage) storePayload(nextPage, result);
        if (!result || !activeCache().itemsByPage.has(nextPage)) {
          if (isCurrentSearch(key, cache)) notify('repagination-failed');
          break;
        }
        if (!isCurrentSearch(key, cache)) return;
        const items = activeCache().itemsByPage.get(nextPage);
        if (!items || items.length === 0) { confirmedEnd = true; break; }
        lastPage = nextPage;
        probed += 1;
      }

      if (destroyed || !isCurrentSearch(key, cache)) return;

      const existing = regionFor(state, anchorPage);
      if (existing) {
        existing.endPage = Math.max(existing.endPage, lastPage);
        existing.planned = true;
      } else if (lastPage > anchorPage) {
        // 只有确实取到了后续页才登记补齐范围；完全失败时保持逐页过滤。
        state.regions.push({ anchorPage, endPage: lastPage, planned: true });
        if (state.regions.length > MAX_REGIONS) state.regions.splice(0, state.regions.length - MAX_REGIONS);
      } else {
        // 无更多结果或探测失败：不登记，退回现有逐页过滤。
        return;
      }
      stateMap.set(key, state);

      const plan = buildPlan(anchorPage, lastPage, cap, true);
      if (__TIME_FILTER_DEV__) {
        devLog.log({
          reason: 'repagination',
          message: '搜索跨页补齐',
          key: `repagination:search:${anchorPage}:${lastPage}:${plan.total}:${plan.pageCount}:${plan.advancedIds.size}`,
          details: {
            source: 'search',
            page: anchorPage,
            scanned: lastPage,
            visible: plan.total,
            pages: plan.pageCount,
            advanced: plan.advancedIds.size,
          },
        });
      }
      if (nativeResult?.key === key && nativeResult.page >= anchorPage && nativeResult.page <= lastPage) {
        const ids = plan.pages.get(nativeResult.page) ?? [];
        publish(nativeResult, slicePayload(nativeResult.payload, ids));
      }
    } catch {
      if (isCurrentSearch(key, cache)) notify('repagination-failed');
    } finally {
      cache.probing = false;
    }
  };

  const transform = (key: string, page: number, payload: unknown, pageSize: number): unknown | undefined => {
      const loc = location()!;
      const { page: locationPage } = readSearchLocation(loc);
      if (page === locationPage) nativeResult = { key, page, payload, capacity: pageSize };
      if (!config.enabled || !config.cutoffMinute) return undefined;
      const cache = activateCache(key);
      storePayload(page, payload);

      const state = stateMap.get(key);
      const region = state ? regionFor(state, page) : undefined;
      if (region?.planned) {
        const cap = capacity();
        const plan = buildPlan(region.anchorPage, region.endPage, cap, true);
        const slice = plan.pages.get(page) ?? [];
        // 已生成计划时始终返回该页切片（即使为空），确保已前移的视频不再在后续页重复出现。
        return slicePayload(payload, slice);
      }

      const cap = capacity();
      const currentItems = activeCache().itemsByPage.get(page) ?? [];
      if (page === locationPage && !cache.probing && !region && needsRepagination(countVisible(currentItems), cap)) {
        void runProbe(page, key, cache);
      }
      return undefined;
  };

  const mountInitial = (): boolean => {
    const loc = location();
    if (!loc) return false;
    const { key, page } = readSearchLocation(loc);
    const store = readSearchStores(documentRef)?.get('searchResponse');
    const data = store?.searchAllResponse;
    if (!store || !data) return false;
    const payload = { data };
    const meta = collectSearchPayload(payload);
    if (page !== meta.page || meta.items.length === 0 || nativeResult) return true;
    const filtered = transform(key, page, payload, meta.items.length);
    if (config.enabled) publish(nativeResult!, filtered ?? filterVideoPayloadDetailed(payload, config).payload);
    return true;
  };

  return {
    apply(next: FilterConfig) {
      if (config.enabled === next.enabled && config.cutoffMinute === next.cutoffMinute) return;
      config = { ...next };
      currentCache = null;
      currentCacheKey = null;
      stateMap.clear();
      if (!nativeResult && !mountInitial() && documentRef && !initialObserver) {
        initialObserver = new MutationObserver(() => {
          if (mountInitial()) initialObserver?.disconnect();
        });
        initialObserver.observe(documentRef, { childList: true, subtree: true, attributes: true, attributeFilter: ['id'] });
      } else if (nativeResult) {
        const { key, page, payload, capacity: pageSize } = nativeResult;
        const loc = location();
        if (!loc || readSearchLocation(loc).key !== key || readSearchLocation(loc).page !== page) return;
        const filtered = transform(key, page, payload, pageSize);
        publish(nativeResult, filtered ?? filterVideoPayloadDetailed(payload, config).payload);
      }
    },
    transformVideo(url: string, payload: unknown, next: FilterConfig): unknown | undefined {
      if (destroyed || !isSearchRoute()) return undefined;
      const loc = location();
      if (!loc) return undefined;
      const request = readSearchRequest(url, loc);
      if (!request) return undefined;
      const meta = collectSearchPayload(payload);
      if (meta.items.length === 0 || (meta.page !== null && meta.page !== request.page)) return undefined;
      config = { ...next };
      return transform(request.key, request.page, payload, meta.items.length);
    },
    destroy() {
      destroyed = true;
      initialObserver?.disconnect();
      if (target) {
        const host = target as Window & { [CONTROLLER_KEY]?: SearchRepaginationHandle };
        if (host[CONTROLLER_KEY] === this) delete host[CONTROLLER_KEY];
      }
    },
  };
}

/** 单例控制器；同页重复创建时复用，避免重复扫描。 */
export function getSearchRepagination(options: SearchRepaginationOptions = {}): SearchRepaginationHandle {
  const target = options.target ?? options.document?.defaultView ?? (typeof window !== 'undefined' ? window : undefined);
  if (target) {
    const host = target as Window & { [CONTROLLER_KEY]?: SearchRepaginationHandle };
    if (host[CONTROLLER_KEY]) return host[CONTROLLER_KEY] as SearchRepaginationHandle;
  }
  const handle = createSearchRepagination(options);
  if (target) (target as Window & { [CONTROLLER_KEY]?: SearchRepaginationHandle })[CONTROLLER_KEY] = handle;
  return handle;
}
