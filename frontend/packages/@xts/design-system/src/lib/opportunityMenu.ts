import { gql } from '@apollo/client';

export interface OpportunityMenuRecord {
  menuId: number;
  menuName: string;
  menuKey: string;
  icon: string | null;
  parentId: number | null;
  sortOrder: number;
  routePath: string | null;
  isActive: boolean;
}

// Shared by the host sidebar and remote guard: real metadata, no fixed menu ID.
export const GET_OPPORTUNITY_MENUS = gql`
  query GetOpportunityMenus {
    menus(asTree: false) {
      menuId
      menuName
      menuKey
      icon
      parentId
      sortOrder
      routePath
      isActive
    }
  }
`;

const OPPORTUNITY_KEYS = new Set(['opportunity', 'opportunities', 'opportunity_management', 'opportunity_tracking']);
const WORKFLOW_KEYS = new Set(['pipeline', 'my_work', 'my_approvals']);
const normalize = (value: string) => value.trim().toLowerCase().replace(/[\s-]+/g, '_');

/** Preserve deep paths while supporting the real catalog's plural root. */
export function canonicalOpportunityPath(path: string): string | null {
  if (path === '/opportunity' || path.startsWith('/opportunity/')) return path;
  if (path === '/opportunities' || path.startsWith('/opportunities/')) return `/opportunity${path.slice('/opportunities'.length)}`;
  return null;
}

export function resolveOpportunityMenus(records: OpportunityMenuRecord[]): OpportunityMenuRecord[] {
  const byId = new Map(records.map(menu => [menu.menuId, menu]));
  function activeAncestors(menu: OpportunityMenuRecord): boolean {
    const seen = new Set<number>([menu.menuId]);
    let parentId = menu.parentId;
    while (parentId !== null) {
      if (seen.has(parentId)) return false;
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent?.isActive) return false;
      parentId = parent.parentId;
    }
    return true;
  }
  return records.filter(menu => {
    if (!menu.isActive || !activeAncestors(menu)) return false;
    // An explicit route belonging to another MFE wins over a matching label.
    if (menu.routePath && !canonicalOpportunityPath(menu.routePath)) return false;
    return Boolean(menu.routePath) || OPPORTUNITY_KEYS.has(normalize(menu.menuKey)) || OPPORTUNITY_KEYS.has(normalize(menu.menuName)) ||
      (menu.parentId !== null && (WORKFLOW_KEYS.has(normalize(menu.menuKey)) || WORKFLOW_KEYS.has(normalize(menu.menuName))) &&
        Boolean(byId.get(menu.parentId) && OPPORTUNITY_KEYS.has(normalize(byId.get(menu.parentId)!.menuKey))));
  }).sort((a, b) => {
    const primary = (menu: OpportunityMenuRecord) => normalize(menu.menuKey) === 'opportunities' ? 0 : 1;
    return primary(a) - primary(b) || a.sortOrder - b.sortOrder || a.menuId - b.menuId;
  });
}

export function hasOpportunityPermission(menus: OpportunityMenuRecord[], hasPermission: (menuKey: string, permission: string) => boolean, permission: string): boolean {
  return menus.some(menu => hasPermission(menu.menuKey, permission));
}

export function opportunityMenuArea(menu: OpportunityMenuRecord): 'opportunities' | 'pipeline' | 'work' | 'approvals' | null {
  const route = menu.routePath && canonicalOpportunityPath(menu.routePath.replace(/\/$/, ''));
  if (route) {
    const segments = route.split('/').filter(Boolean);
    const suffix = normalize(segments.slice(1).join('/'));
    if (segments.length === 1) return 'opportunities';
    if (['work', 'my_work'].includes(suffix)) return 'work';
    if (['approvals', 'my_approvals'].includes(suffix)) return 'approvals';
    if (suffix === 'pipeline') return 'pipeline';
  }
  const keys = [menu.menuKey, menu.menuName].map(normalize);
  // Keep records discoverable before Route Path is configured; navigation
  // links themselves are rendered only when a route exists.
  if (keys.includes('pipeline')) return 'pipeline';
  if (keys.includes('my_work')) return 'work';
  if (keys.includes('my_approvals')) return 'approvals';
  if (keys.some(key => OPPORTUNITY_KEYS.has(key))) return 'opportunities';
  return null;
}

/** Navigation requires the parent and individual child grants, regardless of role. */
export function opportunityMenuPermissions(menus: OpportunityMenuRecord[], hasPermission: (key: string, permission: string) => boolean, _roleName?: string | null) {
  const byId = new Map(menus.map(menu => [menu.menuId, menu]));
  const candidates = resolveOpportunityMenus(menus);
  const activeHierarchy = (menu: OpportunityMenuRecord) => {
    const seen = new Set<number>();
    let current: OpportunityMenuRecord | undefined = menu;
    while (current) {
      if (!current.isActive || seen.has(current.menuId)) return false;
      seen.add(current.menuId);
      if (current.parentId === null) return true;
      const parent: OpportunityMenuRecord | undefined = byId.get(current.parentId);
      if (!parent || !hasPermission(parent.menuKey, 'view')) return false;
      current = parent;
    }
    return false;
  };
  const parents = candidates.filter(menu => opportunityMenuArea(menu) === 'opportunities' && activeHierarchy(menu) && hasPermission(menu.menuKey, 'view'));
  const parentIds = new Set(parents.map(menu => menu.menuId));
  const hasGrantedParent = (menu: OpportunityMenuRecord) => {
    if (!activeHierarchy(menu)) return false;
    let parentId = menu.parentId;
    while (parentId !== null) {
      const parent = byId.get(parentId)!;
      if (opportunityMenuArea(parent) === 'opportunities') return parentIds.has(parentId);
      parentId = parent.parentId;
    }
    return false;
  };
  const grantedChild = (area: 'pipeline' | 'work' | 'approvals') => candidates.some(menu =>
    opportunityMenuArea(menu) === area && hasGrantedParent(menu) && hasPermission(menu.menuKey, 'view'));
  const approvals = grantedChild('approvals');
  const hasChildMenu = (area: 'pipeline' | 'work' | 'approvals') => candidates.some(menu =>
    opportunityMenuArea(menu) === area && hasGrantedParent(menu));
  const childAdd = (area: 'pipeline' | 'work' | 'approvals') => candidates.some(menu =>
    opportunityMenuArea(menu) === area && hasGrantedParent(menu) && hasPermission(menu.menuKey, 'view') && hasPermission(menu.menuKey, 'add'));
  const parentAdd = parents.some(menu => hasPermission(menu.menuKey, 'add'));
  // Parent-level Add applies to all opportunity sections, matching parent Edit.
  // A child-level Add also grants the action within that individual section.
  const pipelineAdd = parentAdd || (hasChildMenu('pipeline') ? childAdd('pipeline') : false);
  const workAdd = parentAdd || (hasChildMenu('work') ? childAdd('work') : false);
  const approvalsAdd = parentAdd || (hasChildMenu('approvals') ? childAdd('approvals') : false);
  return {
    view: parents.length > 0,
    add: parentAdd || pipelineAdd || workAdd || approvalsAdd,
    pipelineAdd,
    workAdd,
    approvalsAdd,
    edit: parents.some(menu => hasPermission(menu.menuKey, 'edit')),
    pipeline: grantedChild('pipeline'),
    work: grantedChild('work'),
    approvals,
    approve: approvals,
  };
}
