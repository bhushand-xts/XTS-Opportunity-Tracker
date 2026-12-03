import { useQuery } from "@apollo/client";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  ArrowUp,
  BadgeCheck,
  BarChart3,
  Bell,
  Briefcase,
  Building2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  ClipboardList,
  Contact,
  FileQuestion,
  FileText,
  FlaskConical,
  GitBranch,
  Kanban,
  Key,
  KeyRound,
  Layers,
  LayoutDashboard,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Menu as MenuLucideIcon,
  Milestone,
  Plus,
  Settings,
  Share2,
  Shield,
  Table2,
  UserCheck,
  UserCog,
  Users,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { ChangePasswordDialog } from "./ChangePasswordDialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  useSidebar,
} from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAuth, type AppPermission } from "@/lib/auth";
import { GET_NAV_MENUS } from "@/lib/nav.queries";
import { GET_MY_PENDING_WORK_COUNT, GET_OPPORTUNITY_MENUS, opportunityMenuArea, opportunityMenuPermissions, resolveOpportunityMenus, type OpportunityMenuRecord } from "@/lib/opportunityMenu";
import { usePageTitle } from "@/lib/pageTitle";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";

interface NavLeaf {
  label: string;
  to: string;
  icon: typeof Table2;
}
interface NavGroup {
  label: string;
  icon: typeof List;
  items: NavLeaf[];
}

// Administration's own sub-navigation (Menu Management, User Management, ...)
// is defined here rather than in the Admin MFE — this sidebar is the single
// shared nav surface for the whole app now, so admin's structure has to live
// wherever that nav lives. The Admin MFE still owns the actual page content
// for each of these routes, just not the links to reach them.
const ADMIN_NAV: NavGroup[] = [
  {
    label: "Menu Management",
    icon: List,
    items: [
      { label: "Menu Master", to: "/admin/menu-management/menu-master", icon: Table2 },
      { label: "Permission Master", to: "/admin/menu-management/permission-master", icon: Key },
      { label: "Menu Permission Mapping", to: "/admin/menu-management/menu-permission-mapping", icon: Link2 },
    ],
  },
  {
    label: "User Management",
    icon: Users,
    items: [
      { label: "Client Master", to: "/admin/user-management/client-master", icon: Contact },
      { label: "Role Master", to: "/admin/user-management/role-master", icon: Shield },
      { label: "Role Menu Permission Assignment", to: "/admin/user-management/role-menu-permission-assignment", icon: Share2 },
      { label: "User Role Assignment", to: "/admin/user-management/user-role-assignment", icon: UserCog },
    ],
  },
  {
    label: "Estimate Management",
    icon: ClipboardList,
    items: [
      { label: "Estimate Phase Master", to: "/admin/estimate-management/estimate-phase-master", icon: ListOrdered },
      { label: "Currency Master", to: "/admin/estimate-management/currency-master", icon: Table2 },
      { label: "Technical Roles and Rate Master", to: "/admin/estimate-management/rate-master", icon: Table2 },
      { label: "Reason Code Master", to: "/admin/estimate-management/reason-code-master", icon: ListChecks },
      { label: "Account Type Master", to: "/admin/estimate-management/account-type-master", icon: Layers },
      { label: "Industry Master", to: "/admin/estimate-management/industry-master", icon: Building2 },
    ],
  },
  {
    label: "Stage Management",
    icon: Workflow,
    items: [
      { label: "Stage Master", to: "/admin/stage-management/stage-master", icon: Milestone },
      { label: "Sub Stage Master", to: "/admin/stage-management/sub-stage-master", icon: GitBranch },
    ],
  },
  {
    label: "RFP Management",
    icon: FileQuestion,
    items: [
      { label: "Generic RFP Question Master", to: "/admin/rfp-management/generic-rfp-question-master", icon: FileQuestion },
    ],
  },
];

// ---------------------------------------------------------------------
// Dynamic Nav (Preview) — built live from mst_menus (via the Menu Master
// admin screen) instead of the hand-written ADMIN_NAV above. Runs alongside
// the static nav so the two can be compared menu-by-menu before ADMIN_NAV is
// deleted and this becomes the only nav. Visible only behind the ?devNav=1
// flag (see useDevNavPreview) — regular users never see it.
// ---------------------------------------------------------------------

interface NavMenuNode {
  menuId: number;
  menuName: string;
  menuKey: string;
  icon: string | null;
  parentId: number | null;
  sortOrder: number;
  routePath: string | null;
  isActive: boolean;
  children?: NavMenuNode[];
}

/** Curated lookup for mst_menus.icon, mirroring mfe-admin's Menu Master (its
 * own copy, in ICON_OPTIONS there) — design-system can't import from an MFE.
 * Includes every icon the real admin menus use, so the preview matches the
 * static sidebar's icons exactly. */
const DYNAMIC_NAV_ICONS: Record<string, LucideIcon> = {
  LayoutDashboard,
  Briefcase,
  Settings,
  ShieldCheck: Shield,
  Shield,
  Users,
  ListChecks,
  Layers,
  Menu: MenuLucideIcon,
  Table2,
  Key,
  Link2,
  Share2,
  UserCog,
  ClipboardList,
  ListOrdered,
  FileQuestion,
  Contact,
};
function resolveDynamicNavIcon(name: string | null): LucideIcon {
  return (name && DYNAMIC_NAV_ICONS[name]) || List;
}

/** Keeps a menu (and its children, recursively) only if it's active and
 * either directly accessible (has a route and the role holds a permission on
 * it) or has at least one accessible descendant — so a group isn't hidden
 * just because it has no permission of its own. */
function filterAccessibleTree(menu: NavMenuNode, hasMenuAccess: (menuKey: string) => boolean): NavMenuNode | null {
  if (!menu.isActive) return null;
  const children = (menu.children ?? [])
    .map((child) => filterAccessibleTree(child, hasMenuAccess))
    .filter((child): child is NavMenuNode => child !== null)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const selfAccessible = Boolean(menu.routePath) && hasMenuAccess(menu.menuKey);
  if (!selfAccessible && children.length === 0) return null;
  return { ...menu, children };
}

/** On, only for this browser, once `?devNav=1` has been visited — `?devNav=0`
 * turns it back off. Lets you flip it on while testing without a code change,
 * while regular users (and you, by default) never see the preview section. */
function useDevNavPreview(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const flag = new URLSearchParams(window.location.search).get("devNav");
    if (flag === "1") window.localStorage.setItem("devNavPreview", "1");
    if (flag === "0") window.localStorage.removeItem("devNavPreview");
    setOn(window.localStorage.getItem("devNavPreview") === "1");
  }, []);
  return on;
}

/** Whether `pathname` matches this menu's own route or any descendant's —
 * used to auto-expand a branch that contains the current page, same as the
 * static nav's activeGroupLabel does for AdminNavGroup. */
function containsRoute(menu: NavMenuNode, pathname: string): boolean {
  if (menu.routePath === pathname) return true;
  return (menu.children ?? []).some((child) => containsRoute(child, pathname));
}

/** " (n)" after the My Pending Work menu: the same opportunities that page lists.
 * Shown only where that menu is already visible; refreshed on navigation, after workflow actions and every minute. */
function PendingWorkCount({ pathname }: { pathname: string }) {
  const { data, error, refetch } = useQuery<{ opportunities: { opportunityId: number }[] }>(GET_MY_PENDING_WORK_COUNT, {
    fetchPolicy: "no-cache", pollInterval: 60_000,
  });
  const firstPath = useRef(pathname);
  useEffect(() => {
    if (pathname === firstPath.current) return; // the initial load already fetched it
    firstPath.current = "";
    void refetch().catch(() => undefined);
  }, [pathname, refetch]);
  // The opportunity app fires this right after an approve / reject / other action succeeds.
  useEffect(() => {
    const refresh = () => void refetch().catch(() => undefined);
    window.addEventListener("xts:pending-work-changed", refresh);
    return () => window.removeEventListener("xts:pending-work-changed", refresh);
  }, [refetch]);
  if (error || !data) return null;
  const count = data.opportunities.length;
  return (
    <span
      aria-label={`${count} pending`}
      className={cn(
        "ml-1 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold leading-none tabular-nums",
        count > 0 ? "bg-amber-500 text-white shadow-sm dark:bg-amber-500/90" : "bg-sidebar-accent text-sidebar-foreground/60",
      )}
    >
      {count}
    </span>
  );
}

/** One node of the dynamic tree: a link if it has no children, otherwise a
 * collapsible group — same expand/collapse interaction as AdminNavGroup in
 * the static nav. Top-level siblings are accordioned one-open-at-a-time by
 * DynamicNavPreview (via the optional open/onOpenChange below); a node
 * rendering its own children lower in the tree falls back to independent,
 * self-managed state, since only the top level had this requested. Starts
 * open when the current page is somewhere inside it, and re-expands if
 * navigation moves into it. */
function DynamicNavNode({
  menu,
  colorIndex = 0,
  pathname,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  menu: NavMenuNode;
  colorIndex?: number;
  pathname: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const Icon = resolveDynamicNavIcon(menu.icon);
  const children = menu.children ?? [];
  const hasChildren = children.length > 0;
  const active = !hasChildren && menu.routePath !== null && pathname === menu.routePath;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(() => containsRoute(menu, pathname));
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = controlledOnOpenChange ?? setUncontrolledOpen;
  useEffect(() => {
    if (containsRoute(menu, pathname)) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, menu.menuId]);

  if (!hasChildren) {
    return (
      <li>
        <Link
          to={menu.routePath ?? "#"}
          className={cn(
            "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-[13px] transition-colors",
            active ? "bg-sidebar-accent font-medium text-rail-active" : "text-sidebar-foreground hover:bg-sidebar-accent",
          )}
        >
          <Icon className="size-4 shrink-0" style={navIconStyle(colorIndex)} />
          <span className="truncate">{menu.menuName}</span>
          {/* Identified by menu key (my_approvals) like the permission checks, so a renamed menu or a different Route Path keeps the count. */}
          {opportunityMenuArea(menu) === "approvals" && <PendingWorkCount pathname={pathname} />}
        </Link>
      </li>
    );
  }

  return (
    <li>
      <Collapsible open={open} onOpenChange={setOpen} className="group/dyn-node">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] font-medium text-sidebar-foreground hover:bg-sidebar-accent"
          >
            <Icon className="size-4 shrink-0" style={navIconStyle(colorIndex)} />
            <span className="flex-1 truncate text-left">{menu.menuName}</span>
            <ChevronDown className="size-3.5 shrink-0 transition-transform group-data-[state=open]/dyn-node:rotate-180" />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="ml-3.5 mt-0.5 flex flex-col gap-0.5 border-l border-sidebar-border pl-2.5">
            {children.map((child, childIndex) => (
              <DynamicNavNode key={child.menuId} menu={child} colorIndex={colorIndex + childIndex + 1} pathname={pathname} />
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function DynamicNavPreview({
  pathname,
  hasMenuAccess,
}: {
  pathname: string;
  hasMenuAccess: (menuKey: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const { data } = useQuery<{ menus: NavMenuNode[] }>(GET_NAV_MENUS, { fetchPolicy: "cache-and-network" });

  const tree = (data?.menus ?? [])
    .map((menu) => filterAccessibleTree(menu, hasMenuAccess))
    .filter((menu): menu is NavMenuNode => menu !== null)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  // Accordion across top-level menus only — opening one closes whichever
  // other top-level menu was open, same one-at-a-time behavior as the
  // static nav's AdminNavGroup siblings.
  const activeTopMenuId = tree.find((menu) => containsRoute(menu, pathname))?.menuId ?? null;
  const [openTopMenuId, setOpenTopMenuId] = useState<number | null>(activeTopMenuId);
  useEffect(() => {
    if (activeTopMenuId !== null) setOpenTopMenuId(activeTopMenuId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="group/dynnav mt-2 border-t border-sidebar-border pt-2">
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          <SidebarMenuButton tooltip="Dynamic Nav (Preview)">
            <FlaskConical style={navIconStyle(3)} />
            <span>Dynamic Nav (Preview)</span>
            <ChevronDown className="ml-auto size-4 shrink-0 transition-transform group-data-[state=open]/dynnav:rotate-180" />
          </SidebarMenuButton>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="ml-2 mt-1 flex flex-col gap-0.5 px-2">
            {tree.length === 0 && (
              <li className="px-2 py-1.5 text-[13px] text-sidebar-foreground/60">
                Nothing to show — no menu has both a Route Path and a permission granted to this role yet.
              </li>
            )}
            {tree.map((menu, index) => (
              <DynamicNavNode
                key={menu.menuId}
                menu={menu}
                colorIndex={index}
                pathname={pathname}
                open={openTopMenuId === menu.menuId}
                onOpenChange={(isOpen) => setOpenTopMenuId(isOpen ? menu.menuId : null)}
              />
            ))}
          </ul>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}

function NotificationsPanel() {
  const { notifications, markAllRead } = useStore();
  const unread = notifications.filter((n) => !n.read).length;
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label="Notifications">
          <Bell className="size-[18px]" />
          {unread > 0 && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-destructive" />}
        </Button>
      </SheetTrigger>
      <SheetContent className="w-[380px] p-0">
        <SheetHeader className="border-b px-5 py-4">
          <SheetTitle className="text-base">Notifications</SheetTitle>
        </SheetHeader>
        <div className="flex items-center justify-between px-5 py-2 text-xs text-muted-foreground">
          <span>{unread} unread</span>
          <Button variant="link" className="h-auto p-0 text-xs font-medium" onClick={markAllRead}>
            Mark all as read
          </Button>
        </div>
        <ul className="divide-y">
          {notifications.map((n) => (
            <li key={n.id} className="flex gap-3 px-5 py-3">
              <span
                className={cn(
                  "mt-1.5 size-2 shrink-0 rounded-full",
                  n.read ? "bg-border" : "bg-primary",
                )}
              />
              <div>
                <p className="text-[13px] leading-snug text-foreground">{n.text}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{n.date}</p>
              </div>
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  );
}

/** Vertically-centered visible toggle, in addition to the Sidebar's own
 * built-in SidebarRail edge-drag affordance — shadcn doesn't ship a visible
 * mid-sidebar trigger out of the box, so this is a small addition on top of
 * the real useSidebar() context, not a replacement for it. */
function MidSidebarToggle() {
  const { state, toggleSidebar } = useSidebar();
  const collapsed = state === "collapsed";
  return (
    <Button
      variant="outline"
      size="icon"
      className="absolute -right-3 top-1/2 z-20 size-6 -translate-y-1/2 rounded-full border-sidebar-border bg-sidebar text-sidebar-foreground shadow-sm hover:bg-sidebar-accent"
      aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      onClick={toggleSidebar}
    >
      {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronLeft className="size-3.5" />}
    </Button>
  );
}

/** The only way to open the sidebar on mobile — it renders as an off-canvas
 * Sheet there, and MidSidebarToggle lives inside the Sidebar itself, so it's
 * hidden along with everything else while the Sheet is closed. This sits in
 * the main header instead (a sibling, not a descendant, of the Sidebar), so
 * it's reachable even when the drawer is shut. Desktop already has
 * MidSidebarToggle for this, so this one only shows below md. */
function MobileSidebarTrigger() {
  const { toggleSidebar } = useSidebar();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="shrink-0 md:hidden"
      aria-label="Open menu"
      onClick={toggleSidebar}
    >
      <MenuLucideIcon className="size-5" />
    </Button>
  );
}

function AdminNavGroup({
  group,
  colorIndex,
  pathname,
  open,
  onOpenChange,
}: {
  group: NavGroup;
  colorIndex: number;
  pathname: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="group/nav-group">
      <SidebarMenuSubItem>
        <CollapsibleTrigger asChild>
          <SidebarMenuSubButton className="h-auto min-h-7 cursor-pointer py-1.5 text-[13px] font-medium tracking-tight">
            <group.icon className="size-4 shrink-0" style={navIconStyle(colorIndex)} />
            <span className="flex-1 truncate">{group.label}</span>
            <ChevronDown className="size-3.5 shrink-0 transition-transform group-data-[state=open]/nav-group:rotate-180" />
          </SidebarMenuSubButton>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="ml-3.5 mt-0.5 flex flex-col gap-0.5 border-l border-sidebar-border pl-2.5">
            {group.items.map((item, itemIndex) => {
              const active = pathname === item.to;
              return (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    className={cn(
                      "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-[13px] transition-colors",
                      active
                        ? "bg-sidebar-accent font-medium text-rail-active"
                        : "text-sidebar-foreground hover:bg-sidebar-accent",
                    )}
                  >
                    <item.icon className="size-4 shrink-0" style={navIconStyle(colorIndex + itemIndex + 1)} />
                    <span className="truncate">{item.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </CollapsibleContent>
      </SidebarMenuSubItem>
    </Collapsible>
  );
}

// Opportunity navigation requires the parent and each child's own View grant.
function OpportunityMenuLink({
  pathname,
  open: opportunityOpen,
  onOpenChange: setOpportunityOpen,
}: {
  pathname: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { hasPermission } = useAuth();
  const onOpportunity = pathname === "/opportunity" || pathname.startsWith("/opportunity/");
  const { data, error, loading, refetch } = useQuery<{ menus: OpportunityMenuRecord[] }>(GET_OPPORTUNITY_MENUS, {
    fetchPolicy: "cache-and-network",
  });
  const menus = resolveOpportunityMenus(data?.menus ?? []);
  const permissions = opportunityMenuPermissions(data?.menus ?? [], hasPermission);
  const menu = permissions.view ? menus.find(record => opportunityMenuArea(record) === 'opportunities' && hasPermission(record.menuKey, 'view')) : undefined;
  if (error && !menu) return (
    <SidebarMenuItem>
      <SidebarMenuButton onClick={() => void refetch().catch(() => undefined)} disabled={loading} tooltip="Retry loading Opportunities menu">
        <Briefcase /><span>{loading ? "Loading Opportunities…" : "Opportunities unavailable · Retry"}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
  if (!menu) return null;
  const Icon = menu.icon ? resolveDynamicNavIcon(menu.icon) : Briefcase;

  return (
    <Collapsible open={opportunityOpen} onOpenChange={setOpportunityOpen} className="group/opportunities">
    <SidebarMenuItem>
      <CollapsibleTrigger asChild>
      <SidebarMenuButton
        isActive={onOpportunity}
        tooltip={menu.menuName}
        className={NAV_BUTTON_CLASS}
      >
          <Icon style={navIconStyle(4, onOpportunity)} />
          <span>{menu.menuName}</span>
          <ChevronDown className="ml-auto size-4 shrink-0 transition-transform group-data-[state=open]/opportunities:rotate-180" />
      </SidebarMenuButton>
      </CollapsibleTrigger>
      <CollapsibleContent>
      <SidebarMenuSub>
        {permissions.pipeline && <SidebarMenuSubItem><SidebarMenuSubButton asChild isActive={pathname === "/opportunity/pipeline" || pathname === "/opportunity"}><Link to="/opportunity/pipeline"><Kanban className="size-4 shrink-0" style={navIconStyle(5)} />All Opportunities</Link></SidebarMenuSubButton></SidebarMenuSubItem>}
        {(permissions.work || permissions.approvals) && <SidebarMenuSubItem><SidebarMenuSubButton asChild isActive={pathname === "/opportunity/my_work" || pathname === "/opportunity/work"}><Link to="/opportunity/my_work"><UserCheck className="size-4 shrink-0" style={navIconStyle(6)} />My Opportunities</Link></SidebarMenuSubButton></SidebarMenuSubItem>}
        {(permissions.approvals || permissions.work) && <SidebarMenuSubItem><SidebarMenuSubButton asChild isActive={pathname === "/opportunity/my_approvals" || pathname === "/opportunity/approvals"}><Link to="/opportunity/my_approvals"><BadgeCheck className="size-4 shrink-0" style={navIconStyle(7)} />My Pending Work<PendingWorkCount pathname={pathname} /></Link></SidebarMenuSubButton></SidebarMenuSubItem>}
      </SidebarMenuSub>
      </CollapsibleContent>
    </SidebarMenuItem>
    </Collapsible>
  );
}

// Reports group: its submenus come from mst_menus (children of the "reports"
// menu), so a new report only needs a Menu Master row with a Route Path plus
// a role grant. Hidden when the role can see none of them.
function ReportsMenuLink({
  pathname,
  hasMenuAccess,
  open: reportsOpen,
  onOpenChange: setReportsOpen,
}: {
  pathname: string;
  hasMenuAccess: (menuKey: string) => boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data } = useQuery<{ menus: NavMenuNode[] }>(GET_NAV_MENUS, { fetchPolicy: "cache-and-network" });
  const reportsMenu = (data?.menus ?? []).find((menu) => menu.menuKey === "reports");
  const tree = reportsMenu ? filterAccessibleTree(reportsMenu, hasMenuAccess) : null;
  const reports = tree?.children ?? [];
  const hasSummaryReport = reports.some((report) => report.routePath === "/reports/opportunity_summary");
  if (!tree) return null;

  return (
    <Collapsible open={reportsOpen} onOpenChange={setReportsOpen} className="group/reports">
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          <SidebarMenuButton tooltip={tree.menuName} className={NAV_BUTTON_CLASS}>
            <BarChart3 style={navIconStyle(2)} />
            <span>{tree.menuName}</span>
            <ChevronDown className="ml-auto size-4 shrink-0 transition-transform group-data-[state=open]/reports:rotate-180" />
          </SidebarMenuButton>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <SidebarMenuSub>
            {reports.map((report, index) => {
              const Icon = resolveDynamicNavIcon(report.icon);
              return (
                <SidebarMenuSubItem key={report.menuId}>
                  <SidebarMenuSubButton asChild isActive={pathname === report.routePath}>
                    <Link to={report.routePath ?? "#"} title={report.menuName}>
                      <Icon className="size-4 shrink-0" style={navIconStyle(3 + index)} />
                      <span>{report.menuName}</span>
                    </Link>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
              );
            })}
            {!hasSummaryReport && <SidebarMenuSubItem>
              <SidebarMenuSubButton asChild isActive={pathname === "/reports/opportunity_summary"}>
                <Link to="/reports/opportunity_summary" title="Opportunity Summary">
                  <FileText className="size-4 shrink-0" style={navIconStyle(3 + reports.length)} />
                  <span>Opportunity Summary</span>
                </Link>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}

function OpportunityCreateShortcut() {
  const { hasPermission } = useAuth();
  const { data, error } = useQuery<{ menus: OpportunityMenuRecord[] }>(GET_OPPORTUNITY_MENUS, { fetchPolicy: 'cache-and-network' });
  const permissions = opportunityMenuPermissions(data?.menus ?? [], hasPermission);
  if (error || !permissions.add) return null;
  return <Button asChild size="icon" className="size-9 rounded-full" aria-label="New opportunity">
    <Link to="/opportunity/new"><Plus className="size-[18px]" /></Link>
  </Button>;
}

// Sidebar icons take colors from this list by position, so neighbors always
// differ. Active items keep the button's own (white) icon instead.
const NAV_ICON_COLORS = [
  "hsl(var(--stage-1))",
  "hsl(var(--stage-2))",
  "hsl(var(--stage-3))",
  "hsl(var(--stage-4))",
  "hsl(var(--stage-5))",
  "hsl(174 72% 38%)",
  "hsl(38 92% 48%)",
];
function navIconStyle(index: number, active = false) {
  return active ? undefined : { color: NAV_ICON_COLORS[index % NAV_ICON_COLORS.length] };
}

// Shared look for the top-level nav items: roomy, rounded, and a gradient
// brand-blue pill with a soft glow when active.
const NAV_BUTTON_CLASS =
  "h-10 rounded-lg font-medium text-sidebar-foreground transition-all duration-200 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground [&>svg]:size-[18px] data-[active=true]:bg-gradient-to-r data-[active=true]:from-brand-from data-[active=true]:to-primary data-[active=true]:font-semibold data-[active=true]:text-sidebar-primary-foreground data-[active=true]:shadow-[0_6px_16px_-4px_hsl(var(--primary)/0.55)] data-[active=true]:hover:text-sidebar-primary-foreground";

function AppSidebar({
  can,
  hasMenuAccess,
  pathname,
}: {
  can: (permission: AppPermission) => boolean;
  hasMenuAccess: (menuKey: string) => boolean;
  pathname: string;
}) {
  const onAdmin = pathname.startsWith("/admin");

  // Accordion across the top-level sections: only one of Opportunities,
  // Reports and Administration is open at a time. Going to a page opens its
  // own section and closes the others; opening one by hand closes the rest.
  type SidebarSection = "opportunities" | "reports" | "admin";
  const routeSection: SidebarSection | null =
    pathname.startsWith("/opportunity/reports/") || pathname === "/reports" || pathname.startsWith("/reports/")
      ? "reports"
      : pathname === "/opportunity" || pathname.startsWith("/opportunity/")
        ? "opportunities"
        : onAdmin
          ? "admin"
          : null;
  const [openSection, setOpenSection] = useState<SidebarSection | null>(routeSection);
  useEffect(() => {
    setOpenSection(routeSection);
  }, [routeSection]);
  const sectionProps = (section: SidebarSection) => ({
    open: openSection === section,
    onOpenChange: (open: boolean) => setOpenSection(open ? section : null),
  });
  const adminOpen = openSection === "admin";
  const setAdminOpen = sectionProps("admin").onOpenChange;
  const showDynamicPreview = useDevNavPreview();

  // Accordion: at most one Administration sub-group open at a time. Landing
  // on one of its pages switches to that group and closes the others; opening
  // a group by hand also closes whichever one was open.
  const activeGroupLabel = ADMIN_NAV.find((group) => group.items.some((item) => pathname === item.to))?.label ?? null;
  const [openGroupLabel, setOpenGroupLabel] = useState<string | null>(activeGroupLabel);
  useEffect(() => {
    if (activeGroupLabel) setOpenGroupLabel(activeGroupLabel);
  }, [activeGroupLabel]);

  return (
    <Sidebar collapsible="icon" className="border-sidebar-border shadow-[4px_0_24px_-12px_rgba(15,23,42,0.18)]">
      {/* No positioning wrapper here on purpose — absolute resolves against
          Sidebar's own outer `fixed inset-y-0` container, which is what
          spans the sidebar's full height. A wrapper div would have zero
          height (its only child is absolutely positioned) and become the
          nearest positioned ancestor instead, pinning this near the top. */}
      <MidSidebarToggle />
      {/* Same h-14 height as the main header below, with the same border-b —
          the two headers sit at the same horizontal line and meet exactly
          at the sidebar's edge, reading as one continuous top bar. */}
      <SidebarHeader className="flex h-14 flex-row items-center gap-2 border-b border-sidebar-border px-3 py-0 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
        <Link
          to="/dashboard"
          className="grid size-9 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-brand-from to-primary text-[13px] font-bold text-brand-foreground shadow-[0_4px_12px_-2px_hsl(var(--primary)/0.5)]"
        >
          XTS
        </Link>
        <span className="truncate text-[15px] font-bold tracking-tight text-foreground group-data-[collapsible=icon]:hidden">
          XTS Opportunity Tracker
        </span>
      </SidebarHeader>
      <SidebarContent>
        <SidebarMenu className="gap-1 px-3 pt-4">
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              isActive={pathname.startsWith("/dashboard")}
              tooltip="Dashboard"
              className={NAV_BUTTON_CLASS}
            >
              <Link to="/dashboard">
                <LayoutDashboard style={navIconStyle(0, pathname.startsWith("/dashboard"))} />
                <span>Dashboard</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>

          <OpportunityMenuLink pathname={pathname} {...sectionProps("opportunities")} />

          <ReportsMenuLink pathname={pathname} hasMenuAccess={hasMenuAccess} {...sectionProps("reports")} />

          {can("admin") && (
            <Collapsible open={adminOpen} onOpenChange={setAdminOpen} className="group/admin">
              <SidebarMenuItem>
                <CollapsibleTrigger asChild>
                  <SidebarMenuButton
                    isActive={onAdmin}
                    tooltip="Administration"
                    className={NAV_BUTTON_CLASS}
                  >
                    <Settings style={navIconStyle(1, onAdmin)} />
                    <span>Administration</span>
                    <ChevronDown className="ml-auto size-4 shrink-0 transition-transform group-data-[state=open]/admin:rotate-180" />
                  </SidebarMenuButton>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <SidebarMenuSub>
                    {ADMIN_NAV.map((group, index) => (
                      <AdminNavGroup
                        key={group.label}
                        group={group}
                        colorIndex={index}
                        pathname={pathname}
                        open={openGroupLabel === group.label}
                        onOpenChange={(open) => setOpenGroupLabel(open ? group.label : null)}
                      />
                    ))}
                  </SidebarMenuSub>
                </CollapsibleContent>
              </SidebarMenuItem>
            </Collapsible>
          )}

          {can("admin") && showDynamicPreview && <DynamicNavPreview pathname={pathname} hasMenuAccess={hasMenuAccess} />}
        </SidebarMenu>
      </SidebarContent>
    </Sidebar>
  );
}

const SCROLL_THRESHOLD = 200;

/** Appears once any scrollable area on the page — the document itself, or an
 * inner panel like the Pipeline board's per-lane scroll (.opp-lane doesn't
 * scroll the window at all) — has scrolled past a short threshold. Listens
 * with `capture: true` because scroll events don't bubble, so this is the
 * only way a single window-level listener can see scrolling inside nested
 * elements. Clicking resets the window and every tracked panel to the top. */
function ScrollToTopButton() {
  const [visible, setVisible] = useState(false);
  const scrolledElsRef = useRef<Set<HTMLElement>>(new Set());
  useEffect(() => {
    const scrolledEls = scrolledElsRef.current;
    const update = () => setVisible(window.scrollY > SCROLL_THRESHOLD || scrolledEls.size > 0);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (target.scrollTop > SCROLL_THRESHOLD) scrolledEls.add(target);
        else scrolledEls.delete(target);
      }
      update();
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", onScroll, true);
  }, []);
  if (!visible) return null;
  return (
    <Button
      variant="outline"
      size="icon"
      className="fixed bottom-6 right-6 z-30 size-10 rounded-full border-sidebar-border bg-card shadow-md hover:bg-accent"
      aria-label="Scroll to top"
      onClick={() => {
        window.scrollTo({ top: 0, behavior: "smooth" });
        scrolledElsRef.current.forEach((el) => el.scrollTo({ top: 0, behavior: "smooth" }));
        scrolledElsRef.current.clear();
        setVisible(false);
      }}
    >
      <ArrowUp className="size-4" />
    </Button>
  );
}

export function AppShell({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  // Who may see the app at all is decided by <AuthGate> in front of this component.
  const { profile, roleName, signOut, can, hasMenuAccess } = useAuth();
  const { currentUser } = useStore();
  const [helpOpen, setHelpOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const pageTitle = usePageTitle();

  const displayRole = roleName ?? "No role assigned";
  const displayName = profile ? `${profile.first_name} ${profile.last_name}` : currentUser.name;
  const initials = profile ? `${profile.first_name[0] ?? ""}${profile.last_name[0] ?? ""}`.toUpperCase() : currentUser.initials;

  return (
    <TooltipProvider delayDuration={120}>
      <SidebarProvider>
        <AppSidebar can={can} hasMenuAccess={hasMenuAccess} pathname={location.pathname} />
        <SidebarInset>
          <header className="relative z-20 flex h-14 shrink-0 items-center gap-3 border-b bg-card px-3 sm:gap-4 sm:px-5">
            <MobileSidebarTrigger />
            <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-tight">{pageTitle}</h1>
            {/* Pages can place a control beside the title here (the dashboard's financial year). */}
            <div id="page-title-addon" className="flex shrink-0 items-center empty:hidden" />
            <div className="flex shrink-0 items-center gap-1 ml-auto">
              {actions}
              <OpportunityCreateShortcut />
              <NotificationsPanel />
              <Button variant="ghost" size="icon" aria-label="Help" onClick={() => setHelpOpen((v) => !v)}>
                <CircleHelp className="size-[18px]" />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="ml-1 flex items-center gap-2 rounded-full py-1 pl-1 pr-1 transition-colors hover:bg-muted sm:pr-3">
                    <Avatar className="size-7">
                      <AvatarFallback className="bg-accent text-[11px] font-semibold text-accent-foreground">
                        {initials}
                      </AvatarFallback>
                    </Avatar>
                    <span className="hidden text-left leading-tight sm:inline">
                      <span className="block text-[12px] font-medium">{displayName}</span>
                      <span className="block text-[11px] text-muted-foreground">{displayRole}</span>
                    </span>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Signed in account</DropdownMenuLabel>
                  <DropdownMenuItem disabled className="text-[13px]">{displayRole}</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-[13px]" onClick={() => setChangePasswordOpen(true)}>
                    <KeyRound className="mr-2 size-4" />
                    Change password
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-[13px]"
                    onClick={() => {
                      void signOut().then(() => navigate("/", { replace: true }));
                    }}
                  >
                    Sign out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </header>
          {helpOpen && (
            <div className="border-b bg-accent px-5 py-2 text-[13px] text-accent-foreground">
              Tip: use the search bar above to jump straight to an opportunity, customer, or contact.
            </div>
          )}
          <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</main>
        </SidebarInset>
      </SidebarProvider>
      <ChangePasswordDialog open={changePasswordOpen} onOpenChange={setChangePasswordOpen} />
      <ScrollToTopButton />
    </TooltipProvider>
  );
}
