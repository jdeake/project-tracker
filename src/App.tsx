import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, Component, type ErrorInfo, type ReactNode } from 'react';
import ReactFlow, {
  addEdge,
  Background,
  Controls,
  MiniMap,
  useEdgesState,
  useNodesState,
  MarkerType,
  NodeResizer,
  Handle,
  Position,
} from 'reactflow';
import type { Connection, Edge, Node } from 'reactflow';
import 'reactflow/dist/style.css';
import './App.css';

class ErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean; error?: Error }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('App error:', error, info);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: 40, fontFamily: 'system-ui' }}>
          <h2>Something went wrong</h2>
          <pre style={{ background: '#fee', padding: 16, borderRadius: 8, overflow: 'auto' }}>
            {this.state.error?.message}
            {import.meta.env.DEV && this.state.error?.stack ? '\n\n' + this.state.error.stack : ''}
          </pre>
          <button onClick={() => window.location.reload()}>Reload</button>
        </div>
      );
    }
    return this.props.children;
  }
}

type Department = {
  id: string;
  number: string;
  rate: number;
};
type Person = {
  id: string;
  name: string;
  departmentId: string;
  defaultAllocation: number;
  startDate?: string;
};
type TaskTemplate = {
  id: string;
  name: string;
  estimatedHours: number;
  parallelInstances?: number; // for CCB approval simulation only
};
type GroupMember = {
  personId: string;
  priority: number; // 1 = highest
};
type Group = {
  id: string;
  name: string;
  templateIds: string[];
  members: GroupMember[];
};
type TemplateWorkflow = {
  id: string;
  name: string;
  templateIds: string[]; // ordered list of templates to drop
  linkPredecessors?: boolean; // auto-link tasks 1→2→3... on drop
};
type TaskData = {
  label: string;
  personId?: string;
  estimatedHours?: number;
  percentComplete?: number;
  templateId?: string;
  notes?: string;
  allocation?: number; // 0-1, overrides person's default for this task
  instances?: number; // number of identical instances (default 1)
  durationMultiplier?: number; // multiplies hours for this task only (default 1)
  startDate?: string; // optional earliest start date (YYYY-MM-DD); defaults to now
  subtitle?: string; // specific label for this instance (e.g. ECN number)
  details?: string; // free-text details for this task
  priorityBoost?: number; // positive = higher priority (scheduled sooner)
  parallelInstances?: number; // max simultaneous instances (multiplies throughput for this task)
  completedDate?: string; // date when marked 100% (YYYY-MM-DD); used for swimlane history
  lagDays?: number; // working days to wait after predecessor finishes (blocks only)
};
type DaySlice = {
  date: string;
  hours: number;
  offsetHours: number; // hours already used in the day before this slice
  dayCapacity: number;
  stackIndex?: number; // for parallel stacking
};
type ScheduledTask = {
  id: string;
  label: string;
  workPackage?: string;
  personId?: string;
  start: string;
  finish: string;
  hours: number;
  pct: number;
  daySlices?: DaySlice[];
};
type Baseline = {
  id: string;
  name: string;
  date: string;
  tasks: ScheduledTask[];
};

const STORAGE_KEY = 'project-tracker-v1';
const APP_VERSION = '2026-11-22A';

const defaultDepartments: Department[] = [
  { id: 'd1', number: '100', rate: 85 },
  { id: 'd2', number: '200', rate: 70 },
];
const defaultPeople: Person[] = [
  { id: 'p1', name: 'Alex', departmentId: 'd1', defaultAllocation: 0.8, startDate: '2026-01-06' },
  { id: 'p2', name: 'Jordan', departmentId: 'd2', defaultAllocation: 1.0, startDate: '2026-01-06' },
];
const defaultTemplates: TaskTemplate[] = [
  { id: 't1', name: 'Design Review', estimatedHours: 8 },
  { id: 't2', name: 'Code Module', estimatedHours: 16 },
];

function PhaseNode({ data, selected }: { data: TaskData; selected: boolean }) {
  return (
    <>
      <NodeResizer color="#4a6cf7" isVisible={selected} minWidth={300} minHeight={200} />
      <Handle type="target" position={Position.Left} />
      <Handle type="source" position={Position.Right} />
      <div style={{ padding: 8, height: '100%', whiteSpace: 'pre-line' }}>{data.label}</div>
    </>
  );
}

function BlockNode({ data, selected }: { data: TaskData; selected: boolean }) {
  return (
    <>
      <NodeResizer color="#666" isVisible={selected} minWidth={180} minHeight={80} />
      <Handle type="target" position={Position.Left} />
      <Handle type="source" position={Position.Right} />
      <div style={{ padding: 6, height: '100%', whiteSpace: 'pre-line' }}>{data.label}</div>
    </>
  );
}

const nodeTypes = { phase: PhaseNode, block: BlockNode };

const defaultNodes: Node<TaskData>[] = [
  {
    id: 'phase-1',
    type: 'phase',
    data: { label: 'Work Package 1' },
    position: { x: 40, y: 40 },
    style: { width: 900, height: 550, background: '#f0f4ff', border: '2px solid #4a6cf7' },
  },
];

function getNextId(prefix: string, existingNodes: Node[]): string {
  const nums = existingNodes
    .filter((n) => n.id.startsWith(prefix + '-'))
    .map((n) => parseInt(n.id.split('-')[1], 10))
    .filter((n) => !isNaN(n));
  const max = nums.length ? Math.max(...nums) : 0;
  return `${prefix}-${max + 1}`;
}

// Major US holidays (extend as needed). Format: YYYY-MM-DD
const DEFAULT_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19',
  '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-05-31', '2027-06-18',
  '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24', '2027-12-31',
]);

function isHoliday(dateStr: string, holidays: Set<string> = DEFAULT_HOLIDAYS): boolean {
  return holidays.has(dateStr);
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}
function parseDateUTC(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function isWeekend(dateStr: string): boolean {
  const d = parseDateUTC(dateStr);
  const dow = d.getUTCDay();
  return dow === 0 || dow === 6;
}

function isNonWorkingDay(dateStr: string, holidays: Set<string> = DEFAULT_HOLIDAYS): boolean {
  return isWeekend(dateStr) || isHoliday(dateStr, holidays);
}

function addWorkingDays(dateStr: string, days: number, holidays: Set<string> = DEFAULT_HOLIDAYS): string {
  if (days <= 0) return dateStr;
  let d = parseDateUTC(dateStr);
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    const ds = d.toISOString().slice(0, 10);
    if (!isNonWorkingDay(ds, holidays)) added++;
  }
  return d.toISOString().slice(0, 10);
}

function todayStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function nowDateTime(): string {
  const d = new Date();
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function addDays(dateStr: string, days: number): string {
  const d = parseDateUTC(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  const da = parseDateUTC(a);
  const db = parseDateUTC(b);
  return Math.round((db.getTime() - da.getTime()) / (1000 * 60 * 60 * 24));
}

function nextWorkDays(n: number): string[] {
  const days: string[] = [];
  let d = parseDateUTC(todayStr());
  while (days.length < n) {
    const ds = d.toISOString().slice(0, 10);
    if (!isNonWorkingDay(ds)) days.push(ds);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
}

function prevWorkingDay(dateStr: string): string {
  let d = parseDateUTC(dateStr);
  while (true) {
    d.setUTCDate(d.getUTCDate() - 1);
    const ds = d.toISOString().slice(0, 10);
    if (!isNonWorkingDay(ds)) return ds;
  }
}

function getDaysInRange(start: string, end: string): string[] {
  const days: string[] = [];
  let d = parseDateUTC(start);
  const endD = parseDateUTC(end);
  while (d <= endD) {
    days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
}

const barColors = ['#f97316', '#22c55e', '#a855f7', '#ef4444', '#3b82f6', '#eab308'];

function loadSaved() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getNodeKind(id: string): 'task' | 'block' | 'phase' | 'other' {
  if (id.startsWith('task-')) return 'task';
  if (id.startsWith('block-')) return 'block';
  if (id.startsWith('phase-')) return 'phase';
  return 'other';
}

function stopKey(e: React.KeyboardEvent | React.MouseEvent) {
  // Only stop bubbling. Never stopImmediatePropagation — that kills typing in Electron.
  e.stopPropagation();
}

// Explicitly focus the element on mousedown so Electron actually routes keys to it
function focusAndStop(e: React.MouseEvent) {
  e.stopPropagation();
  const el = e.currentTarget as HTMLElement;
  if (el && typeof el.focus === 'function') el.focus();
}

export default function App() {
  const saved = useMemo(() => loadSaved(), []);
  const [nodes, setNodes, onNodesChange] = useNodesState(saved?.nodes || defaultNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(saved?.edges || []);
  const [departments, setDepartments] = useState<Department[]>(saved?.departments || defaultDepartments);
  const [people, setPeople] = useState<Person[]>(saved?.people || defaultPeople);
  const [templates, setTemplates] = useState<TaskTemplate[]>(saved?.templates || defaultTemplates);
  const [groups, setGroups] = useState<Group[]>(saved?.groups || []);
  const [templateWorkflows, setTemplateWorkflows] = useState<TemplateWorkflow[]>(saved?.templateWorkflows || []);
  const [baselines, setBaselines] = useState<Baseline[]>(saved?.baselines || []);
  const [view, setView] = useState<'diagram' | 'list' | 'people' | 'templates' | 'swim' | 'departments' | 'holidays'>('diagram');
  const [swimMode, setSwimMode] = useState<'package' | 'daily' | 'weekly' | 'month' | 'blocks' | 'subtitles' | 'details'>('package');
  const [dayOffset, setDayOffset] = useState(0);
  const [showBlocks, setShowBlocks] = useState(false);
  const [staggerTasks, setStaggerTasks] = useState(false);
  const [linkMode, setLinkMode] = useState<'predecessor' | 'priority'>('predecessor');
  const [customHolidays, setCustomHolidays] = useState<string[]>(saved?.customHolidays || []);
  const [hydrated, setHydrated] = useState(false);
  const allHolidays = useMemo(() => {
    const s = new Set(DEFAULT_HOLIDAYS);
    customHolidays.forEach((h) => { if (h) s.add(h); });
    return s;
  }, [customHolidays]);
  const isNonWorking = (d: string) => isNonWorkingDay(d, allHolidays);
  const addWorking = (d: string, n: number) => addWorkingDays(d, n, allHolidays);
  const [showCriticalPath, setShowCriticalPath] = useState(false);
  const [showPredLinks, setShowPredLinks] = useState(false);
  const [largeBars, setLargeBars] = useState(false);
  const [filterPerson, setFilterPerson] = useState<string>('');
  const [filterPhase, setFilterPhase] = useState<string>('');
  const [filterBlock, setFilterBlock] = useState<string[]>([]);
  const [filterSubtitle, setFilterSubtitle] = useState<string[]>([]);
  const [filterDetails, setFilterDetails] = useState<string[]>([]);
  const [filterTask, setFilterTask] = useState<string[]>([]);
  const [listFilterPerson, setListFilterPerson] = useState<string>('');
  const [listFilterPhase, setListFilterPhase] = useState<string>('');
  const [listFilterBlock, setListFilterBlock] = useState<string[]>([]);
  const [listFilterSubtitle, setListFilterSubtitle] = useState<string[]>([]);
  const [listFilterDetails, setListFilterDetails] = useState<string[]>([]);
  const [listMode, setListMode] = useState<'current' | 'compare'>('current');
  const [hideComplete, setHideComplete] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [localLabel, setLocalLabel] = useState('');
  const [localSubtitle, setLocalSubtitle] = useState('');
  const [localDetails, setLocalDetails] = useState('');
  const [localNotes, setLocalNotes] = useState('');
  const [editingTemplate, setEditingTemplate] = useState<{ id: string; name: string; hours: string } | null>(null);
  const [clipboard, setClipboard] = useState<{ nodes: Node<TaskData>[]; edges: Edge[] } | null>(null);
  const [lastClickPos, setLastClickPos] = useState<{ x: number; y: number } | null>(null);
  const flowRef = useRef<HTMLDivElement>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [history, setHistory] = useState<any[]>([]);
  const [baselineA, setBaselineA] = useState<string>('');
  const [baselineB, setBaselineB] = useState<string>('');
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [baselineModal, setBaselineModal] = useState(false);
  const [baselineName, setBaselineName] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState<{ type: 'node' | 'edge' | 'baseline' | 'person'; id?: string } | null>(null);
  const swimContainerRef = useRef<HTMLDivElement>(null);
  const [linkPositions, setLinkPositions] = useState<Record<string, { xStart: number; xEnd: number; y: number }>>({});

  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileMenuRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pushHistory = useCallback(() => {
    setHistory((h) => {
      const snap = {
        nodes: JSON.parse(JSON.stringify(nodes)),
        edges: JSON.parse(JSON.stringify(edges)),
        departments: JSON.parse(JSON.stringify(departments)),
        people: JSON.parse(JSON.stringify(people)),
        templates: JSON.parse(JSON.stringify(templates)),
        groups: JSON.parse(JSON.stringify(groups)),
        templateWorkflows: JSON.parse(JSON.stringify(templateWorkflows)),
        baselines: JSON.parse(JSON.stringify(baselines)),
        customHolidays: [...customHolidays],
      };
      return [...h, snap].slice(-30);
    });
  }, [nodes, edges, departments, people, templates, groups, templateWorkflows, baselines, customHolidays]);

  const undo = useCallback(() => {
    if (history.length === 0) return;
    const prev = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    setNodes(prev.nodes);
    setEdges(prev.edges);
    setDepartments(prev.departments);
    setPeople(prev.people);
    setTemplates(prev.templates);
    setGroups(prev.groups || []);
    setTemplateWorkflows(prev.templateWorkflows || []);
    setBaselines(prev.baselines);
    if (prev.customHolidays) setCustomHolidays(prev.customHolidays);
    setSelectedId(null);
    setSelectedEdgeId(null);
  }, [history, setNodes, setEdges]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'z') {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) {
        return;
      }
      if (selectedEdgeId) {
        e.preventDefault();
        setDeleteConfirm({ type: 'edge', id: selectedEdgeId });
      } else if (selectedId) {
        e.preventDefault();
        setDeleteConfirm({ type: 'node', id: selectedId });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, selectedEdgeId]);

  // Copy / Paste (Ctrl+C / Ctrl+V)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) return;
      if (!(e.metaKey || e.ctrlKey)) return;

      if (e.key === 'c' && selectedId) {
        e.preventDefault();
        const root = nodes.find((n) => n.id === selectedId);
        if (!root) return;
        // Collect root + all descendants
        const collect = (id: string): Node<TaskData>[] => {
          const kids = nodes.filter((n) => n.parentNode === id);
          return [nodes.find((n) => n.id === id)!, ...kids.flatMap((k) => collect(k.id))];
        };
        const toCopy = collect(selectedId);
        const ids = new Set(toCopy.map((n) => n.id));
        const relatedEdges = edges.filter((ed) => ids.has(ed.source) && ids.has(ed.target));
        setClipboard({ nodes: toCopy, edges: relatedEdges });
      }

      if (e.key === 'v' && clipboard) {
        e.preventDefault();
        const idMap: Record<string, string> = {};
        const root = clipboard.nodes[0];
        const rootKind = root.id.startsWith('phase-') ? 'phase' : root.id.startsWith('block-') ? 'block' : 'task';
        // Determine new parent: selected node if compatible, else keep original
        let newParent: string | undefined;
        if (selectedId) {
          const sel = nodes.find((n) => n.id === selectedId);
          if (sel) {
            if (rootKind === 'task' && sel.id.startsWith('block-')) newParent = sel.id;
            // Allow pasting a block into a phase or another block
            if (rootKind === 'block' && (sel.id.startsWith('phase-') || sel.id.startsWith('block-'))) newParent = sel.id;
          }
        }
        // Position: if pasting into a parent, place inside it;
        // if a node is selected, place near it; otherwise offset from original
        let rootPos: { x: number; y: number };
        if (newParent) {
          rootPos = { x: 30, y: 40 };
        } else if (selectedId) {
          const sel = nodes.find((n) => n.id === selectedId);
          rootPos = sel ? { x: sel.position.x + 40, y: sel.position.y + 40 } : { x: root.position.x + 50, y: root.position.y + 50 };
        } else {
          rootPos = { x: root.position.x + 50, y: root.position.y + 50 };
        }
        const newNodes: Node<TaskData>[] = clipboard.nodes.map((n) => {
          const prefix = n.id.startsWith('phase-') ? 'phase' : n.id.startsWith('block-') ? 'block' : 'task';
          const newId = getNextId(prefix, [...nodes, ...Object.values(idMap).map((id) => ({ id } as Node))]);
          idMap[n.id] = newId;
          const isRoot = n.id === root.id;
          // Children keep their original relative position (ReactFlow child positions are relative to parent)
          const pos = isRoot ? rootPos : { x: n.position.x, y: n.position.y };
          return {
            ...n,
            id: newId,
            position: pos,
            selected: true,
            data: { ...n.data },
            parentNode: isRoot && newParent ? newParent : (n.parentNode && idMap[n.parentNode] ? idMap[n.parentNode] : n.parentNode),
          };
        });
        // Fix parentNode references for non-root nodes
        newNodes.forEach((n) => {
          if (n.parentNode && idMap[n.parentNode]) n.parentNode = idMap[n.parentNode];
        });
        const newEdges: Edge[] = clipboard.edges.map((ed) => ({
          ...ed,
          id: `e-${idMap[ed.source]}-${idMap[ed.target]}`,
          source: idMap[ed.source],
          target: idMap[ed.target],
        }));
        setNodes((nds) => [...nds.map((n) => ({ ...n, selected: false })), ...newNodes]);
        setEdges((eds) => [...eds, ...newEdges]);
        if (newNodes.length) setSelectedId(newNodes[0].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, clipboard, nodes, edges, setNodes, setEdges, lastClickPos]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (fileMenuRef.current && !fileMenuRef.current.contains(e.target as unknown as globalThis.Node)) {
        setFileMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const data = { nodes, edges, departments, people, templates, groups, templateWorkflows, baselines, customHolidays };
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch (e) {
        console.warn('Could not save to localStorage', e);
      }
      try {
        (window as any).electronAPI?.saveData?.(data);
      } catch (e) {
        console.error('Automatic save failed:', e);
      }
    }, 500);
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [hydrated, nodes, edges, departments, people, templates, groups, templateWorkflows, baselines, customHolidays]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        if ((window as any).electronAPI?.loadData) {
          const data = await (window as any).electronAPI.loadData();
          if (!cancelled && data?.nodes) {
            setNodes(data.nodes);
            setEdges(data.edges || []);
            setDepartments(data.departments || defaultDepartments);
            setPeople(data.people || defaultPeople);
            setTemplates(data.templates || defaultTemplates);
            setGroups(data.groups || []);
            setTemplateWorkflows(data.templateWorkflows || []);
            if (data.customHolidays) setCustomHolidays(data.customHolidays);
            setBaselines(data.baselines || []);
            setTimeout(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); }, 100);
          }
        }
      } catch (err) {
        console.error('Load failed', err);
      } finally {
        if (!cancelled) setHydrated(true);
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  const getTaskCost = (taskNode: Node<TaskData> | undefined, person: Person | undefined, rate: number, totalHours: number): number => {
    if (!person || !Number.isFinite(rate) || !Number.isFinite(totalHours) || totalHours <= 0) return 0;
    const alloc = taskNode?.data.allocation != null && taskNode.data.allocation > 0
      ? taskNode.data.allocation
      : (person.defaultAllocation ?? 1);
    return rate * totalHours * alloc;
  };

  const getLiveHours = useCallback((node: Node<TaskData>): number => {
    if (node.data.templateId) {
      const tmpl = templates.find((t) => t.id === node.data.templateId);
      if (tmpl) return tmpl.estimatedHours;
    }
    const byName = templates.find((t) => t.name === node.data.label);
    if (byName) return byName.estimatedHours;
    return node.data.estimatedHours ?? 0;
  }, [templates]);

  const getLiveLabel = useCallback((node: Node<TaskData>): string => {
    if (node.data.templateId) {
      const tmpl = templates.find((t) => t.id === node.data.templateId);
      if (tmpl) return tmpl.name;
    }
    return node.data.label;
  }, [templates]);

  const getWorkPackageName = useCallback((nodeId: string): string => {
    let current = nodes.find((n) => n.id === nodeId);
    while (current) {
      if (current.id.startsWith('phase-')) return current.data.label;
      if (!current.parentNode) break;
      current = nodes.find((n) => n.id === current!.parentNode);
    }
    return '';
  }, [nodes]);

  const clearSaved = () => {
    if (window.confirm('Clear all saved data and start over?')) {
      localStorage.removeItem(STORAGE_KEY);
      window.location.reload();
    }
  };

  const manualSave = () => {
    const data = { nodes, edges, departments, people, templates, groups, templateWorkflows, baselines, customHolidays };
    if ((window as any).electronAPI?.saveData) {
      (window as any).electronAPI.saveData(data);
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      alert('Saved.');
    } catch (e) {
      alert('Save failed: ' + (e as Error).message);
    }
  };

  const saveToFile = () => {
    const data = { nodes, edges, departments, people, templates, groups, templateWorkflows, baselines, customHolidays };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `project-tracker-${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const openFromFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const data = JSON.parse(ev.target?.result as string);
        if (data.nodes && data.edges) {
          setNodes(data.nodes);
          setEdges(data.edges);
          setDepartments(data.departments || defaultDepartments);
          setPeople(data.people || defaultPeople);
          setTemplates(data.templates || defaultTemplates);
          setGroups(data.groups || []);
          setTemplateWorkflows(data.templateWorkflows || []);
          setBaselines(data.baselines || []);
          if (data.customHolidays) setCustomHolidays(data.customHolidays);
          setSelectedId(null);
          setSelectedEdgeId(null);
          alert('File loaded successfully.');
        } else {
          alert('Invalid file format.');
        }
      } catch {
        alert('Could not read file.');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const canLink = useCallback((sourceId: string, targetId: string): boolean => {
    if (sourceId === targetId) return false;
    const sk = getNodeKind(sourceId);
    const tk = getNodeKind(targetId);
    if (sk !== tk) return false;

    const sourceNode = nodes.find((n) => n.id === sourceId);
    const targetNode = nodes.find((n) => n.id === targetId);
    if (!sourceNode || !targetNode) return false;

    if (sk === 'task') {
      return !!sourceNode.parentNode && sourceNode.parentNode === targetNode.parentNode;
    }
    if (sk === 'block') {
      // Blocks can link across work packages (both predecessor and priority)
      return true;
    }
    if (sk === 'phase') {
      return true;
    }
    return false;
  }, [nodes]);

  const onConnect = useCallback(
    (params: Connection) => {
      if (!params.source || !params.target) return;
      if (!canLink(params.source, params.target)) return;
      pushHistory();
      const isPriority = linkMode === 'priority';
      setEdges((eds) =>
        addEdge(
          {
            ...params,
            type: 'smoothstep',
            data: { kind: isPriority ? 'priority' : 'predecessor' },
            style: isPriority
              ? { stroke: '#2563eb', strokeWidth: 2, strokeDasharray: '6 4' }
              : { stroke: '#222', strokeWidth: 2.5 },
            markerEnd: { type: MarkerType.ArrowClosed, color: isPriority ? '#2563eb' : '#222' },
            zIndex: 2000,
            label: isPriority ? 'priority' : undefined,
          },
          eds
        )
      );
    },
    [setEdges, pushHistory, canLink]
  );

  const getDescendants = useCallback((nodeId: string): string[] => {
    const children = nodes.filter((n) => n.parentNode === nodeId).map((n) => n.id);
    return children.concat(children.flatMap(getDescendants));
  }, [nodes]);

  const performDelete = (type: 'node' | 'edge' | 'baseline' | 'person', id?: string) => {
    pushHistory();
    if (type === 'edge' && id) {
      setEdges((eds) => eds.filter((e) => e.id !== id));
      setSelectedEdgeId(null);
    } else if (type === 'node' && id) {
      const toDelete = new Set([id, ...getDescendants(id)]);
      setNodes((nds) => nds.filter((n) => !toDelete.has(n.id)));
      setEdges((eds) => eds.filter((e) => !toDelete.has(e.source) && !toDelete.has(e.target)));
      setSelectedId(null);
    } else if (type === 'baseline' && id) {
      setBaselines((bs) => bs.filter((b) => b.id !== id));
      if (baselineA === id) setBaselineA('');
      if (baselineB === id) setBaselineB('');
    } else if (type === 'person' && id) {
      setPeople((ps) => ps.filter((p) => p.id !== id));
      setNodes((nds) =>
        nds.map((n) =>
          n.data.personId === id ? { ...n, data: { ...n.data, personId: undefined } } : n
        )
      );
    }
    setDeleteConfirm(null);
  };

  const doDeleteSelected = () => {
    if (selectedEdgeId) {
      if (window.confirm('Delete selected link?')) {
        performDelete('edge', selectedEdgeId);
      }
    } else if (selectedId) {
      if (window.confirm('Delete selected item and all children?')) {
        performDelete('node', selectedId);
      }
    }
  };

  const getEffectivePerson = useCallback((nodeId: string): string | undefined => {
    let current = nodes.find((n) => n.id === nodeId);
    while (current) {
      if (current.data.personId) return current.data.personId;
      if (!current.parentNode) break;
      current = nodes.find((n) => n.id === current!.parentNode);
    }
    return undefined;
  }, [nodes]);

  const getPercentComplete = useCallback((nodeId: string): number => {
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) return 0;
    if (node.id.startsWith('task-')) return node.data.percentComplete ?? 0;
    const children = nodes.filter((n) => n.parentNode === nodeId);
    if (children.length === 0) return 0;
    const sum = children.reduce((s, c) => s + getPercentComplete(c.id), 0);
    return Math.round(sum / children.length);
  }, [nodes]);

  const getRate = (personId?: string) => {
    if (!personId) return 0;
    const person = people.find((p) => p.id === personId);
    if (!person) return 0;
    const dept = departments.find((d) => d.id === person.departmentId);
    return dept?.rate ?? 0;
  };

  const predSuccMap = useMemo(() => {
    const map: Record<string, { isPred: boolean; isSucc: boolean }> = {};
    edges.forEach((e) => {
      if (!map[e.source]) map[e.source] = { isPred: false, isSucc: false };
      if (!map[e.target]) map[e.target] = { isPred: false, isSucc: false };
      map[e.source].isPred = true;
      map[e.target].isSucc = true;
    });
    return map;
  }, [edges]);

  // Nodes signature excluding selection (so clicks don't trigger reschedule)
  const nodesKey = useMemo(() => 
    nodes.map((n) => `${n.id}:${n.data.label}:${n.data.subtitle}:${n.data.details}:${n.data.notes}:${n.data.percentComplete}:${n.data.personId}:${n.data.estimatedHours}:${n.data.instances}:${n.data.durationMultiplier}:${n.data.allocation}:${n.data.startDate}:${n.parentNode}`).join('|'),
    [nodes]
  );
  // Compute labels only when data changes (not on drag)
  const nodeLabels = useMemo(() => {
    const map: Record<string, string> = {};
    nodes.forEach((n) => {
      const personId = getEffectivePerson(n.id);
      const person = people.find((p) => p.id === personId);
      const pct = getPercentComplete(n.id);
      const baseHours = n.id.startsWith('task-') ? getLiveHours(n) : n.data.estimatedHours;
      const inst = n.id.startsWith('task-') ? (n.data.instances ?? 1) : 1;
      const totalHours = (baseHours ?? 0) * inst;
      const ps = predSuccMap[n.id];
      let markers = '';
      if (ps?.isPred) markers += ' [P]';
      if (ps?.isSucc) markers += ' [S]';
      const hoursStr = n.id.startsWith('task-') && baseHours != null ? ` (${totalHours}h)` : '';
      const instStr = inst > 1 ? ` x${inst}` : '';
      const sub = n.data.subtitle ? ` [${n.data.subtitle}]` : '';
      const liveName = n.id.startsWith('task-') ? getLiveLabel(n) : n.data.label;
      map[n.id] = person
        ? `${liveName}${sub}${instStr}${hoursStr}${markers}\n(${person.name}) ${pct}%`
        : `${liveName}${sub}${instStr}${hoursStr}${markers}\n${pct}%`;
    });
    return map;
  }, [nodesKey, people, getEffectivePerson, getPercentComplete, predSuccMap, getLiveHours, getLiveLabel]);

  // Memoize and reuse node references when label is unchanged
  const displayNodes = useMemo(() => {
    return nodes.map((n) => {
      const label = nodeLabels[n.id] ?? n.data.label;
      if (label === n.data.label) return n;
      return { ...n, data: { ...n.data, label } };
    });
  }, [nodes, nodeLabels]);

  const totalCost = useMemo(() => {
    return nodes
      .filter((n) => n.id.startsWith('task-'))
      .reduce((sum, t) => {
        const personId = getEffectivePerson(t.id);
        const rate = getRate(personId);
        const baseHours = getLiveHours(t);
        const person = people.find((p) => p.id === personId);
        if (!rate || !baseHours || !person) return sum;
        const taskNode = nodes.find((n) => n.id === t.id);
        const totalHours = baseHours * (t.data.instances ?? 1) * (t.data.durationMultiplier ?? 1);
        return sum + getTaskCost(taskNode, person, rate, totalHours);
      }, 0);
  }, [nodesKey, people, departments, getEffectivePerson, getLiveHours]);

  const growToFit = (parentId: string) => {
    setNodes((nds) => {
      const children = nds.filter((n) => n.parentNode === parentId);
      if (children.length === 0) return nds;
      const maxRight = Math.max(...children.map((c) => c.position.x + ((c.style?.width as number) || 200)));
      const maxBottom = Math.max(...children.map((c) => c.position.y + ((c.style?.height as number) || 70)));
      return nds.map((n) => {
        if (n.id !== parentId) return n;
        const curW = (n.style?.width as number) || 300;
        const curH = (n.style?.height as number) || 200;
        return {
          ...n,
          style: {
            ...n.style,
            width: Math.max(maxRight + 80, curW),
            height: Math.max(maxBottom + 80, curH),
          },
        };
      });
    });
  };

  const addPhase = () => {
    pushHistory();
    const id = getNextId('phase', nodes);
    setNodes((nds) =>
      nds.concat({
        id,
        type: 'phase',
        data: { label: 'New Work Package' },
        position: { x: 100 + nds.length * 30, y: 60 },
        style: { width: 850, height: 500, background: '#f0f4ff', border: '2px solid #4a6cf7' },
      })
    );
  };

  const addBlock = () => {
    pushHistory();
    // Allow phase or block as parent (nested blocks)
    const selected = selectedId ? nodes.find((n) => n.id === selectedId) : null;
    const parent = (selected && (selected.id.startsWith('phase-') || selected.id.startsWith('block-')))
      ? selectedId
      : nodes.find((n) => n.id.startsWith('phase-'))?.id;
    if (!parent) return;
    const siblings = nodes.filter((n) => n.parentNode === parent && n.id.startsWith('block-'));
    const id = getNextId('block', nodes);
    setNodes((nds) =>
      nds.concat({
        id,
        type: 'block',
        data: { label: 'New Block' },
        position: { x: 50 + (siblings.length % 3) * 340, y: 80 + Math.floor(siblings.length / 3) * 220 },
        parentNode: parent,
        extent: 'parent',
        style: { width: 310, height: 190, background: '#fff', border: '1px solid #888' },
      })
    );
    setTimeout(() => growToFit(parent), 100);
  };

  const addFromTemplate = (template: TaskTemplate, parentId: string) => {
    if (!parentId) return;
    pushHistory();
    const siblings = nodes.filter((n) => n.parentNode === parentId && n.id.startsWith('task-'));
    const id = getNextId('task', nodes);
    const newTask: Node<TaskData> = {
      id,
      data: {
        label: template.name,
        estimatedHours: template.estimatedHours,
        percentComplete: 0,
        templateId: template.id,
        parallelInstances: template.parallelInstances,
      },
      position: { x: 25 + (siblings.length % 2) * 210, y: 45 + Math.floor(siblings.length / 2) * 75 },
      parentNode: parentId,
      extent: 'parent',
      style: { width: 190, background: '#e8f5e9', whiteSpace: 'pre-line' },
    };
    setNodes((nds) => nds.concat(newTask));
    setTimeout(() => growToFit(parentId), 50);
  };

  const addWorkflow = (workflow: TemplateWorkflow, parentId: string) => {
    if (!parentId || workflow.templateIds.length === 0) return;
    pushHistory();
    const siblings = nodes.filter((n) => n.parentNode === parentId && n.id.startsWith('task-'));
    const newTasks: Node<TaskData>[] = [];
    workflow.templateIds.forEach((tid) => {
      const tmpl = templates.find((t) => t.id === tid);
      if (!tmpl) return;
      const id = getNextId('task', [...nodes, ...newTasks]);
      const idx = siblings.length + newTasks.length;
      newTasks.push({
        id,
        data: {
          label: tmpl.name,
          estimatedHours: tmpl.estimatedHours,
          percentComplete: 0,
          templateId: tmpl.id,
          parallelInstances: tmpl.parallelInstances,
        },
        position: { x: 25 + (idx % 2) * 210, y: 45 + Math.floor(idx / 2) * 75 },
        parentNode: parentId,
        extent: 'parent',
        style: { width: 190, background: '#e8f5e9', whiteSpace: 'pre-line' },
      });
    });
    if (newTasks.length > 0) {
      setNodes((nds) => nds.concat(newTasks));
      // Create predecessor links from each task to the next (if enabled)
      if (workflow.linkPredecessors && newTasks.length > 1) {
        const newEdges: Edge[] = [];
        for (let i = 0; i < newTasks.length - 1; i++) {
          newEdges.push({
            id: `e-${newTasks[i].id}-${newTasks[i + 1].id}`,
            source: newTasks[i].id,
            target: newTasks[i + 1].id,
            type: 'smoothstep',
            style: { stroke: '#222', strokeWidth: 2.5 },
            markerEnd: { type: MarkerType.ArrowClosed, color: '#222' },
            zIndex: 2000,
            data: { kind: 'predecessor' },
          });
        }
        setEdges((eds) => [...eds, ...newEdges]);
      }
      setTimeout(() => growToFit(parentId), 50);
    }
  };

  const assignPerson = (nodeId: string, personId: string | undefined) => {
    pushHistory();
    const idsToUpdate = [nodeId, ...getDescendants(nodeId)];
    setNodes((nds) =>
      nds.map((n) =>
        idsToUpdate.includes(n.id) ? { ...n, data: { ...n.data, personId } } : n
      )
    );
  };

  // Auto-assign people to tasks based on groups, priority, and string ownership
  const runAutoAssign = (overwrite: boolean) => {
    pushHistory();
    const taskNodes = nodes.filter((n) => n.id.startsWith('task-'));
    const predEdges = edges.filter((e) => (e.data as any)?.kind !== 'priority');

    // Build predecessor adjacency (undirected for string detection)
    const adj: Record<string, Set<string>> = {};
    taskNodes.forEach((t) => { adj[t.id] = new Set(); });
    predEdges.forEach((e) => {
      if (adj[e.source] && adj[e.target]) {
        adj[e.source].add(e.target);
        adj[e.target].add(e.source);
      }
    });

    // Find strings (connected components)
    const visited = new Set<string>();
    const strings: Node<TaskData>[][] = [];
    for (const t of taskNodes) {
      if (visited.has(t.id)) continue;
      const stack = [t.id];
      const component: Node<TaskData>[] = [];
      while (stack.length) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const node = taskNodes.find((n) => n.id === cur);
        if (node) component.push(node);
        for (const nb of adj[cur] || []) {
          if (!visited.has(nb)) stack.push(nb);
        }
      }
      if (component.length) strings.push(component);
    }

    // Map templateId -> group
    const templateToGroup: Record<string, Group> = {};
    groups.forEach((g) => {
      g.templateIds.forEach((tid) => { templateToGroup[tid] = g; });
    });

    // Track assigned hours per person
    const personHours: Record<string, number> = {};
    people.forEach((p) => { personHours[p.id] = 0; });

    // Count existing assignments if not overwriting
    if (!overwrite) {
      taskNodes.forEach((t) => {
        const pid = t.data.personId;
        if (pid) {
          const hrs = (t.data.estimatedHours || 0) * (t.data.instances || 1) * (t.data.durationMultiplier ?? 1) * (1 - (t.data.percentComplete || 0) / 100);
          personHours[pid] = (personHours[pid] || 0) + hrs;
        }
      });
    }

    const newAssignments: Record<string, string | undefined> = {};

    // Compute priority levels (lower = higher priority)
    const priorityEdges = edges.filter((e) => (e.data as any)?.kind === 'priority');
    const priorityBefore: Record<string, Set<string>> = {};
    taskNodes.forEach((t) => { priorityBefore[t.id] = new Set(); });
    const getTasksInside = (nodeId: string): string[] => {
      const direct = nodes.filter((n) => n.parentNode === nodeId);
      const tasks = direct.filter((n) => n.id.startsWith('task-')).map((n) => n.id);
      return tasks.concat(direct.flatMap((c) => getTasksInside(c.id)));
    };
    for (const edge of priorityEdges) {
      const predTasks = edge.source.startsWith('task-') ? [edge.source] : getTasksInside(edge.source);
      const succTasks = edge.target.startsWith('task-') ? [edge.target] : getTasksInside(edge.target);
      for (const succ of succTasks) {
        for (const pred of predTasks) {
          if (succ !== pred) priorityBefore[succ].add(pred);
        }
      }
    }
    const priorityLevel: Record<string, number> = {};
    const hasPriorityOver = (id: string) => {
      for (const succ of Object.keys(priorityBefore)) {
        if (priorityBefore[succ].has(id)) return true;
      }
      return false;
    };
    const computeLevel = (id: string, visiting: Set<string>): number => {
      if (priorityLevel[id] !== undefined) return priorityLevel[id];
      if (visiting.has(id)) return 999;
      visiting.add(id);
      const preds = priorityBefore[id];
      if (!preds || preds.size === 0) {
        priorityLevel[id] = hasPriorityOver(id) ? 1 : 999;
      } else {
        let maxPred = 0;
        for (const pred of preds) {
          maxPred = Math.max(maxPred, computeLevel(pred, visiting));
        }
        priorityLevel[id] = maxPred + 1;
      }
      // Apply manual priority boost (positive boost = higher priority)
      const node = taskNodes.find((n) => n.id === id);
      const boost = node?.data.priorityBoost || 0;
      priorityLevel[id] = Math.max(1, priorityLevel[id] - boost);
      visiting.delete(id);
      return priorityLevel[id];
    };
    taskNodes.forEach((t) => computeLevel(t.id, new Set()));

    // Sort tasks by priority level (high priority first), then assign to least-loaded person
    const sortedTasks = [...taskNodes].sort((a, b) => {
      const pa = priorityLevel[a.id] ?? 999;
      const pb = priorityLevel[b.id] ?? 999;
      return pa - pb;
    });

    for (const t of sortedTasks) {
      if (!overwrite && t.data.personId) continue;
      // Skip tasks in blocks named "things I forgot"
      let parent = nodes.find((n) => n.id === t.parentNode);
      while (parent) {
        if (parent.id.startsWith('block-') && parent.data.label?.toLowerCase() === 'things i forgot') break;
        parent = nodes.find((n) => n.id === parent.parentNode);
      }
      if (parent && parent.data.label?.toLowerCase() === 'things i forgot') continue;
      const tmplId = t.data.templateId;
      const group = tmplId ? templateToGroup[tmplId] : undefined;
      if (!group || group.members.length === 0) continue;

      // Sort by current hours first (balance load), then by priority as tiebreaker
      const sorted = [...group.members].sort((a, b) => {
        const ha = personHours[a.personId] || 0;
        const hb = personHours[b.personId] || 0;
        if (ha !== hb) return ha - hb;
        return a.priority - b.priority;
      });

      const chosen = sorted[0].personId;
      newAssignments[t.id] = chosen;
      const hrs = (t.data.estimatedHours || 0) * (t.data.instances || 1) * (t.data.durationMultiplier ?? 1) * (1 - (t.data.percentComplete || 0) / 100);
      personHours[chosen] = (personHours[chosen] || 0) + hrs;
    }

    setNodes((nds) =>
      nds.map((n) => {
        if (newAssignments[n.id] !== undefined) {
          return { ...n, data: { ...n.data, personId: newAssignments[n.id] } };
        }
        if (overwrite && n.id.startsWith('task-')) {
          return { ...n, data: { ...n.data, personId: undefined } };
        }
        return n;
      })
    );
  };

  const renameNode = (nodeId: string, newLabel: string) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, label: newLabel } } : n))
    );
  };

  const setPercent = (nodeId: string, pct: number) => {
    pushHistory();
    const today = todayStr();
    setNodes((nds) =>
      nds.map((n) => {
        if (n.id !== nodeId) return n;
        const wasComplete = (n.data.percentComplete ?? 0) >= 100;
        const nowComplete = pct >= 100;
        let completedDate = n.data.completedDate;
        if (nowComplete && !wasComplete) {
          completedDate = today;
        } else if (!nowComplete && wasComplete) {
          completedDate = undefined;
        }
        return { ...n, data: { ...n.data, percentComplete: pct, completedDate } };
      })
    );
  };

  const setNotes = (nodeId: string, notes: string) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, notes } } : n))
    );
  };

  const setAllocation = (nodeId: string, alloc: number | undefined) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, allocation: alloc } } : n))
    );
  };

  const setDurationMultiplier = (nodeId: string, mult: number) => {
    const safe = clamp(mult, 0.1, 100);
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, durationMultiplier: safe } } : n))
    );
  };
  const setInstances = (nodeId: string, count: number) => {
    const safe = clamp(Math.floor(count), 1, 1000);
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, instances: safe } } : n))
    );
  };
  const setParallelInstances = (nodeId: string, parallel: number) => {
    const safe = clamp(Math.floor(parallel), 1, 100);
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, parallelInstances: safe } } : n))
    );
  };

  const setStartDate = (nodeId: string, date: string | undefined) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, startDate: date || undefined } } : n))
    );
  };

  const setSubtitle = (nodeId: string, subtitle: string) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, subtitle: subtitle || undefined } } : n))
    );
  };

  const setDetails = (nodeId: string, details: string) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, details: details || undefined } } : n))
    );
  };

  // Propagate subtitle, details, notes down predecessor chain
  const propagateDownChain = (nodeId: string, field: 'subtitle' | 'details' | 'notes') => {
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const value = node.data[field];
    if (!value) return;
    // Build successor map from predecessor edges
    const predEdges = edges.filter((e) => (e.data as any)?.kind !== 'priority');
    const successors: Record<string, string[]> = {};
    predEdges.forEach((e) => {
      if (!successors[e.source]) successors[e.source] = [];
      successors[e.source].push(e.target);
    });
    // Walk down the chain
    const toUpdate = new Set<string>();
    const stack = [nodeId];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const succ of successors[cur] || []) {
        if (!toUpdate.has(succ) && succ !== nodeId) {
          toUpdate.add(succ);
          stack.push(succ);
        }
      }
    }
    if (toUpdate.size === 0) return;
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => {
        if (!toUpdate.has(n.id)) return n;
        return {
          ...n,
          data: {
            ...n.data,
            [field]: value,
          },
        };
      })
    );
  };

  const setLagDays = (nodeId: string, days: number) => {
    pushHistory();
    setNodes((nds) =>
      nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, lagDays: days > 0 ? days : undefined } } : n))
    );
  };

  const selectedNode = nodes.find((n) => n.id === selectedId);

  // Sync local text state when selection changes
  useEffect(() => {
    if (selectedNode) {
      setLocalLabel(getLiveLabel(selectedNode));
      setLocalSubtitle(selectedNode.data.subtitle || '');
      setLocalDetails(selectedNode.data.details || '');
      setLocalNotes(selectedNode.data.notes || '');
    }
  }, [selectedId]);

  const scheduledTasks: ScheduledTask[] = useMemo(() => {
    const taskNodes = nodes.filter((n) => n.id.startsWith('task-'));
    if (taskNodes.length === 0) return [];

    const predEdges = edges.filter((e) => (e.data as any)?.kind !== 'priority');
    const priorityEdges = edges.filter((e) => (e.data as any)?.kind === 'priority');

    const mustFinishBefore: Record<string, Set<string>> = {};
    const priorityBefore: Record<string, Set<string>> = {};
    taskNodes.forEach((t) => {
      mustFinishBefore[t.id] = new Set();
      priorityBefore[t.id] = new Set();
    });

    const getTasksInside = (nodeId: string): string[] => {
      const direct = nodes.filter((n) => n.parentNode === nodeId);
      const tasks = direct.filter((n) => n.id.startsWith('task-')).map((n) => n.id);
      return tasks.concat(direct.flatMap((c) => getTasksInside(c.id)));
    };

    for (const edge of predEdges) {
      const predTasks = edge.source.startsWith('task-') ? [edge.source] : getTasksInside(edge.source);
      const succTasks = edge.target.startsWith('task-') ? [edge.target] : getTasksInside(edge.target);

      for (const succ of succTasks) {
        for (const pred of predTasks) {
          if (succ !== pred) {
            mustFinishBefore[succ].add(pred);
          }
        }
      }
    }
    for (const edge of priorityEdges) {
      const predTasks = edge.source.startsWith('task-') ? [edge.source] : getTasksInside(edge.source);
      const succTasks = edge.target.startsWith('task-') ? [edge.target] : getTasksInside(edge.target);
      for (const succ of succTasks) {
        for (const pred of predTasks) {
          if (succ !== pred) priorityBefore[succ].add(pred);
        }
      }
    }

    // Compute priority levels from priority chains (lower = higher priority)
    // Level 1: nothing has priority over it, but it has priority over others
    // Level N: max level of tasks that have priority over it + 1
    // Unrelated tasks get a high level (lowest priority)
    const priorityLevel: Record<string, number> = {};
    const hasPriorityOver = (id: string) => {
      for (const succ of Object.keys(priorityBefore)) {
        if (priorityBefore[succ].has(id)) return true;
      }
      return false;
    };
    const computeLevel = (id: string, visiting: Set<string>): number => {
      if (priorityLevel[id] !== undefined) return priorityLevel[id];
      if (visiting.has(id)) return 999;
      visiting.add(id);
      const preds = priorityBefore[id];
      if (!preds || preds.size === 0) {
        priorityLevel[id] = hasPriorityOver(id) ? 1 : 999;
      } else {
        let maxPred = 0;
        for (const pred of preds) {
          maxPred = Math.max(maxPred, computeLevel(pred, visiting));
        }
        priorityLevel[id] = maxPred + 1;
      }
      // Apply manual priority boost (positive boost = higher priority)
      const node = taskNodes.find((n) => n.id === id);
      const boost = node?.data.priorityBoost || 0;
      priorityLevel[id] = Math.max(1, priorityLevel[id] - boost);
      visiting.delete(id);
      return priorityLevel[id];
    };
    taskNodes.forEach((t) => computeLevel(t.id, new Set()));

    const finishMap: Record<string, { date: string; offsetHours: number; dayCapacity: number; fraction: number }> = {};
    const lagApplied = new Set<string>(); // tracks blocks that have already had lag applied
    // Remaining hours available per person per day (key: personId|YYYY-MM-DD)
    const dayCapacity: Record<string, number> = {};
    const personNext: Record<string, string> = {};
    people.forEach((p) => {
      personNext[p.id] = p.startDate || todayStr();
    });

    // Parallel slot tracking: personId|templateId|date -> count of concurrent instances
    const parallelSlots: Record<string, number> = {};
    const getParallelKey = (pid: string, tmplId: string, date: string) => `${pid}|${tmplId}|${date}`;
    const getParallelCount = (pid: string, tmplId: string, date: string) => parallelSlots[getParallelKey(pid, tmplId, date)] || 0;
    const useParallelSlot = (pid: string, tmplId: string, date: string) => {
      const k = getParallelKey(pid, tmplId, date);
      parallelSlots[k] = (parallelSlots[k] || 0) + 1;
    };

    const getDayKey = (pid: string, date: string) => `${pid}|${date}`;
    const getRemaining = (pid: string, date: string, dailyCap: number) => {
      const k = getDayKey(pid, date);
      if (dayCapacity[k] === undefined) dayCapacity[k] = dailyCap;
      return dayCapacity[k];
    };
    const consume = (pid: string, date: string, hours: number) => {
      const k = getDayKey(pid, date);
      dayCapacity[k] = (dayCapacity[k] ?? 0) - hours;
    };
    const release = (pid: string, date: string, hours: number) => {
      const k = getDayKey(pid, date);
      dayCapacity[k] = (dayCapacity[k] ?? 0) + hours;
    };

    const result: ScheduledTask[] = [];
    const done = new Set<string>();

    const isReady = (id: string) => {
      for (const pred of mustFinishBefore[id]) {
        if (!done.has(pred)) return false;
      }
      return true;
    };

    let guard = 0;
    while (done.size < taskNodes.length && guard < taskNodes.length * 10) {
      guard++;
      const ready = taskNodes.filter((n) => !done.has(n.id) && isReady(n.id));
      if (ready.length === 0) break;

      const earliestPossible = (id: string): string => {
        const personId = getEffectivePerson(id);
        let earliest = personId ? personNext[personId] || todayStr() : todayStr();
        for (const pid of mustFinishBefore[id]) {
          const pf = finishMap[pid];
          if (pf && pf.date > earliest) earliest = pf.date;
        }
        return earliest;
      };
      ready.sort((a, b) => {
        const aPri = priorityLevel[a.id] ?? 999;
        const bPri = priorityLevel[b.id] ?? 999;
        // Priority first: high-priority ready work gets capacity before lower-priority work
        if (aPri !== bPri) return aPri - bPri;
        // Then earliest possible start (maximize parallel work within same priority)
        const aEarliest = earliestPossible(a.id);
        const bEarliest = earliestPossible(b.id);
        if (aEarliest !== bEarliest) return aEarliest.localeCompare(bEarliest);
        return mustFinishBefore[a.id].size - mustFinishBefore[b.id].size;
      });

      let scheduledAny = false;
      for (const node of ready) {
        if (done.has(node.id)) continue;

        const personId = getEffectivePerson(node.id);
        const person = people.find((p) => p.id === personId);
        const tmplEarly = templates.find((t) => t.id === node.data.templateId);
        const parallelEarly = Math.max(1, tmplEarly?.parallelInstances ?? node.data.parallelInstances ?? 1);
        const isParallelEarly = parallelEarly > 1;
        // Parallel tasks start as early as possible (after predecessors); others scan for capacity
        let cursor = todayStr();
        if (personId && !isParallelEarly) {
          const personStart = person?.startDate || todayStr();
          if (personStart > cursor) cursor = personStart;
          // Scan forward from today looking for a day with remaining capacity
          let scan = cursor;
          let found = false;
          for (let d = 0; d < 365 && !found; d++) {
            if (!isNonWorking(scan)) {
              const remain = getRemaining(personId, scan, 8 * Math.max(person?.defaultAllocation ?? 1, 0.1));
              if (remain > 0.01) { cursor = scan; found = true; break; }
            }
            scan = addWorking(scan, 1);
          }
          if (!found) cursor = personNext[personId] || todayStr();
        } else if (personId) {
          const personStart = person?.startDate || todayStr();
          if (personStart > cursor) cursor = personStart;
        }

        // Honor task-level earliest start date if set
        if (node.data.startDate && node.data.startDate > cursor) {
          cursor = node.data.startDate;
        }

        while (isNonWorking(cursor)) {
          cursor = addWorking(cursor, 1);
        }

        const baseHours = getLiveHours(node);
        const instances = node.data.instances ?? 1;
        const durMult = node.data.durationMultiplier ?? 1;
        const tmpl = templates.find((t) => t.id === node.data.templateId);
        const parallel = Math.max(1, tmpl?.parallelInstances ?? node.data.parallelInstances ?? 1);
        const isParallel = parallel > 1;
        const pctComplete = node.data.percentComplete ?? 0;
        const alloc = node.data.allocation != null && node.data.allocation > 0
          ? node.data.allocation
          : (person?.defaultAllocation ?? 1);
        const dailyCap = 8 * Math.max(alloc, 0.1);

        // Completed tasks: exit early using completedDate, do not consume capacity or affect successors
        if (pctComplete >= 100) {
          const completedDate = node.data.completedDate;
          if (completedDate) {
            finishMap[node.id] = {
              date: completedDate,
              offsetHours: dailyCap,
              dayCapacity: dailyCap,
              fraction: 1,
            };
          }
          const liveName = getLiveLabel(node);
          const displayLabel = node.data.subtitle
            ? `${liveName} [${node.data.subtitle}]`
            : liveName;
          result.push({
            id: node.id,
            label: displayLabel,
            workPackage: getWorkPackageName(node.id),
            personId,
            start: completedDate || '',
            finish: completedDate || '',
            hours: baseHours * instances * durMult,
            pct: 100,
            daySlices: [],
          });
          done.add(node.id);
          scheduledAny = true;
          break;
        }

        let hoursLeft = baseHours * instances * durMult;

        // Latest predecessor finish wins (date + fraction of that day)
        let latestPredDate = cursor;
        let latestPredFraction = 0;
        for (const pid of mustFinishBefore[node.id]) {
          const pf = finishMap[pid];
          if (!pf) continue;
          if (pf.date > latestPredDate || (pf.date === latestPredDate && pf.fraction > latestPredFraction)) {
            latestPredDate = pf.date;
            latestPredFraction = pf.fraction;
          }
        }
        // Force start no earlier than the latest predecessor
        if (latestPredDate > cursor) {
          cursor = latestPredDate;
        }
        // Apply block lag only once per block, and only when there is a known predecessor
        const blockNode = nodes.find((n) => n.id === node.parentNode);
        const lagDays = blockNode?.data.lagDays || 0;
        const hasKnownPredecessor = [...(mustFinishBefore[node.id] || [])].some((pid) => finishMap[pid]);
        if (lagDays > 0 && hasKnownPredecessor && blockNode && !lagApplied.has(blockNode.id)) {
          cursor = addWorking(cursor, lagDays);
          lagApplied.add(blockNode.id);
        }

        // Walk forward day by day, consuming only remaining capacity
        let start: string | null = null;
        let finish = cursor;
        const daySlices: DaySlice[] = [];
        while (hoursLeft > 0.01) {
          if (isNonWorking(cursor)) {
            cursor = addWorking(cursor, 1);
            continue;
          }
          // Parallel tasks bypass normal capacity; limited only by their own slot count
          let remain: number;
          if (isParallel && personId && node.data.templateId) {
            const slotCount = getParallelCount(personId, node.data.templateId, cursor);
            if (slotCount >= parallel) {
              cursor = addWorking(cursor, 1);
              continue;
            }
            remain = dailyCap; // full day available for this parallel slot
          } else {
            remain = personId ? getRemaining(personId, cursor, dailyCap) : dailyCap;
            if (remain <= 0.01) {
              cursor = addWorking(cursor, 1);
              continue;
            }
          }
          // On the latest predecessor's finish day, do not start before its finish fraction of the day
          let effectiveRemain = remain;
          let effectiveOffset = isParallel ? 0 : (dailyCap - remain);
          // Safeguard: if capacity has already been used on this day, force offset
          if (personId) {
            const k = getDayKey(personId, cursor);
            if (dayCapacity[k] !== undefined && dayCapacity[k] < dailyCap) {
              const used = dailyCap - dayCapacity[k];
              if (used > effectiveOffset) {
                effectiveOffset = used;
                effectiveRemain = Math.max(0, dailyCap - used);
              }
            }
          }
          if (cursor === latestPredDate && latestPredFraction > 0) {
            const predFinishHours = latestPredFraction * dailyCap;
            if (predFinishHours > effectiveOffset) {
              effectiveOffset = predFinishHours;
              effectiveRemain = Math.max(0, dailyCap - predFinishHours);
            }
          }
          if (effectiveRemain <= 0.01) {
            cursor = addWorking(cursor, 1);
            continue;
          }
          if (!start) {
            start = cursor;
          }
          const use = Math.min(hoursLeft, effectiveRemain);
          const offsetHours = effectiveOffset;
          daySlices.push({ date: cursor, hours: use, offsetHours, dayCapacity: dailyCap });
          if (personId) {
            if (isParallel && node.data.templateId) {
              useParallelSlot(personId, node.data.templateId, cursor);
            } else {
              consume(personId, cursor, use);
            }
          }
          hoursLeft -= use;
          finish = cursor;
          if (hoursLeft > 0.01) cursor = addWorking(cursor, 1);
        }
        if (!start) start = cursor;

        // Incomplete work that started before today: always re-anchor to today (or next work day)
        const pct = node.data.percentComplete ?? 0;
        const today = todayStr();
        if (pct < 100 && start < today) {
          // Release the first allocation so we don't double-consume
          if (personId && !isParallel) {
            for (const sl of daySlices) {
              release(personId, sl.date, sl.hours);
            }
          }
          const remainingFraction = (100 - pct) / 100;
          let remainingHours = (baseHours * instances * (node.data.durationMultiplier ?? 1)) * remainingFraction;
          // Rebuild slices from today forward using remaining hours only
          const newSlices: DaySlice[] = [];
          let cursor2 = today;
          while (isNonWorking(cursor2)) cursor2 = addWorking(cursor2, 1);
          let newStart: string | null = null;
          let newFinish = cursor2;
          while (remainingHours > 0.01) {
            if (isNonWorking(cursor2)) { cursor2 = addWorking(cursor2, 1); continue; }
            const remain = personId ? getRemaining(personId, cursor2, dailyCap) : dailyCap;
            if (remain <= 0.01) { cursor2 = addWorking(cursor2, 1); continue; }
            if (!newStart) newStart = cursor2;
            const use = Math.min(remainingHours, remain);
            const offsetHours = dailyCap - remain;
            newSlices.push({ date: cursor2, hours: use, offsetHours, dayCapacity: dailyCap });
            if (personId) consume(personId, cursor2, use);
            remainingHours -= use;
            newFinish = cursor2;
            if (remainingHours > 0.01) cursor2 = addWorking(cursor2, 1);
          }
          if (newStart) {
            start = newStart;
            finish = newFinish;
            daySlices.length = 0;
            daySlices.push(...newSlices);
          }
        }

        // HARD CONSTRAINT: never start before the latest predecessor finishes
        let predFinishDate = start;
        let predFinishFrac = 0;
        for (const pid of mustFinishBefore[node.id]) {
          const pf = finishMap[pid];
          if (!pf) continue;
          if (pf.date > predFinishDate || (pf.date === predFinishDate && pf.fraction > predFinishFrac)) {
            predFinishDate = pf.date;
            predFinishFrac = pf.fraction;
          }
        }
        if (predFinishDate > start) {
          start = predFinishDate;
          // Drop any slices that start before the predecessor finish
          while (daySlices.length > 0 && daySlices[0].date < predFinishDate) {
            daySlices.shift();
          }
          if (daySlices.length === 0) finish = predFinishDate;
        }

        const lastSlice = daySlices[daySlices.length - 1];
        finishMap[node.id] = lastSlice
          ? {
              date: lastSlice.date,
              offsetHours: lastSlice.offsetHours + lastSlice.hours,
              dayCapacity: lastSlice.dayCapacity,
              fraction: (lastSlice.offsetHours + lastSlice.hours) / lastSlice.dayCapacity,
            }
          : { date: finish, offsetHours: 0, dayCapacity: dailyCap, fraction: 0 };
        if (personId && hoursLeft <= 0.01 && daySlices.length === 0) {
          // Completed (zero-hour) task: do not advance personNext; day stays available
        } else if (personId) {
          const last = daySlices[daySlices.length - 1];
          if (last && (last.offsetHours + last.hours) >= last.dayCapacity - 0.01) {
            personNext[personId] = addWorking(finish, 1);
          } else {
            personNext[personId] = finish;
          }
        }

        const liveName = getLiveLabel(node);
        const displayLabel = node.data.subtitle
          ? `${liveName} [${node.data.subtitle}]`
          : liveName;
        result.push({
          id: node.id,
          label: displayLabel,
          workPackage: getWorkPackageName(node.id),
          personId,
          start,
          finish,
          hours: baseHours * instances * (node.data.durationMultiplier ?? 1),
          pct: node.data.percentComplete ?? 0,
          daySlices,
        });
        done.add(node.id);
        scheduledAny = true;
        break;
      }
      if (!scheduledAny) break;
    }

    for (const node of taskNodes) {
      if (!done.has(node.id)) {
        const personId = getEffectivePerson(node.id);
        const liveName = getLiveLabel(node);
        const displayLabel = node.data.subtitle
          ? `${liveName} [${node.data.subtitle}]`
          : liveName;
        result.push({
          id: node.id,
          label: displayLabel,
          workPackage: getWorkPackageName(node.id),
          personId,
          start: todayStr(),
          finish: todayStr(),
          hours: getLiveHours(node) * (node.data.instances ?? 1) * (node.data.durationMultiplier ?? 1),
          pct: node.data.percentComplete ?? 0,
        });
      }
    }

    // Distribute undated completed tasks backward (max 5 per day), starting yesterday
    const undatedCompleted = result.filter((t) => {
      const n = nodes.find((x) => x.id === t.id);
      return (n?.data.percentComplete ?? 0) >= 100 && !n?.data.completedDate && !n?.data.startDate;
    });
    if (undatedCompleted.length > 0) {
      let cursor = prevWorkingDay(todayStr());
      let placed = 0;
      for (const t of undatedCompleted) {
        if (placed >= 5) {
          cursor = prevWorkingDay(cursor);
          placed = 0;
        }
        t.start = cursor;
        t.finish = cursor;
        placed++;
      }
    }

    return result;
  }, [nodesKey, edges, people, templates, allHolidays]);

  const confirmCutBaseline = () => {
    const name = baselineName.trim() || `Baseline ${baselines.length + 1}`;
    pushHistory();
    const newBaseline: Baseline = {
      id: `bl-${Date.now()}`,
      name,
      date: nowDateTime(),
      tasks: JSON.parse(JSON.stringify(scheduledTasks)),
    };
    setBaselines((bs) => [...bs, newBaseline]);
    setBaselineModal(false);
    setBaselineName('');
  };

  const filteredScheduled = useMemo(() => {
    const today = todayStr();
    return scheduledTasks.filter((t) => {
      if (filterPerson && t.personId !== filterPerson) return false;
      if (filterPhase || filterBlock.length > 0) {
        let cur = nodes.find((n) => n.id === t.id);
        let inPhase = !filterPhase;
        let inBlock = filterBlock.length === 0;
        while (cur) {
          if (filterPhase && cur.id === filterPhase) inPhase = true;
          if (filterBlock.length > 0 && filterBlock.includes(cur.id)) inBlock = true;
          if (!cur.parentNode) break;
          cur = nodes.find((n) => n.id === cur.parentNode);
        }
        if (!inPhase || !inBlock) return false;
      }
      if (filterSubtitle.length > 0) {
        const node = nodes.find((n) => n.id === t.id);
        const sub = node?.data.subtitle || '';
        if (!filterSubtitle.includes(sub)) return false;
      }
      if (filterDetails.length > 0) {
        const node = nodes.find((n) => n.id === t.id);
        const det = node?.data.details || '';
        if (!filterDetails.includes(det)) return false;
      }
      if (filterTask.length > 0 && !filterTask.includes(t.id)) return false;
      if (swimMode === 'daily') {
        const node = nodes.find((n) => n.id === t.id);
        const isComplete = (node?.data.percentComplete ?? 0) >= 100;
        if (isComplete) {
          // Only show if completion date matches today
          const cDate = node?.data.completedDate || t.start;
          return cDate === today;
        }
        if (t.start <= today && today <= t.finish) return true;
        return !!(t.daySlices && t.daySlices.some((sl) => sl.date === today));
      }
      if (swimMode === 'weekly') {
        const base = addWorking(today, dayOffset);
        const work: string[] = [];
        let d = new Date(base + 'T00:00:00');
        while (work.length < 6) {
          const ds = d.toISOString().slice(0, 10);
          if (!isNonWorking(ds)) work.push(ds);
          d.setDate(d.getDate() + 1);
        }
        const node = nodes.find((n) => n.id === t.id);
        const isComplete = (node?.data.percentComplete ?? 0) >= 100;
        if (isComplete) {
          const cDate = node?.data.completedDate || t.start;
          return work.includes(cDate);
        }
        if (work.some((d) => t.start <= d && d <= t.finish)) return true;
        return !!(t.daySlices && t.daySlices.some((sl) => work.includes(sl.date)));
      }
      if (swimMode === 'month') {
        const monthEnd = addDays(today, 30);
        const node = nodes.find((n) => n.id === t.id);
        const isComplete = (node?.data.percentComplete ?? 0) >= 100;
        if (isComplete) {
          const cDate = node?.data.completedDate || t.start;
          return cDate >= today && cDate <= monthEnd;
        }
        return t.start <= monthEnd && t.finish >= today;
      }
      return true;
    });
  }, [scheduledTasks, filterPerson, filterPhase, filterBlock, filterSubtitle, filterDetails, filterTask, swimMode, dayOffset, nodes]);

  // Measure actual bar positions for predecessor links
  useLayoutEffect(() => {
    if (!showPredLinks || !swimContainerRef.current) return;
    const container = swimContainerRef.current;
    const bars = container.querySelectorAll('[data-task-bar]');
    const next: Record<string, { xStart: number; xEnd: number; y: number }> = {};
    const cRect = container.getBoundingClientRect();
    bars.forEach((el) => {
      const id = el.getAttribute('data-task-id');
      if (!id) return;
      const r = el.getBoundingClientRect();
      const xStart = ((r.left - cRect.left) / cRect.width) * 100;
      const xEnd = ((r.right - cRect.left) / cRect.width) * 100;
      const y = r.top - cRect.top + r.height / 2;
      if (!next[id] || xStart < next[id].xStart) {
        next[id] = { xStart, xEnd, y };
      } else {
        next[id].xEnd = Math.max(next[id].xEnd, xEnd);
      }
    });
    setLinkPositions(next);
  }, [showPredLinks, filteredScheduled, swimMode, dayOffset, largeBars, staggerTasks, nodes, edges]);


  const tasksByPerson = useMemo(() => {
    const map: Record<string, ScheduledTask[]> = {};
    people.forEach((p) => (map[p.id] = []));
    filteredScheduled.forEach((t) => {
      if (t.personId && map[t.personId]) map[t.personId].push(t);
    });
    Object.values(map).forEach((arr) => arr.sort((a, b) => a.start.localeCompare(b.start)));
    return map;
  }, [filteredScheduled, people]);

  const filteredListTasks = useMemo(() => {
    return scheduledTasks
      .filter((t) => {
        if (listFilterPerson && t.personId !== listFilterPerson) return false;
        if (listFilterPhase || listFilterBlock.length > 0) {
          let cur = nodes.find((n) => n.id === t.id);
          let inPhase = !listFilterPhase;
          let inBlock = listFilterBlock.length === 0;
          while (cur) {
            if (listFilterPhase && cur.id === listFilterPhase) inPhase = true;
            if (listFilterBlock.length > 0 && listFilterBlock.includes(cur.id)) inBlock = true;
            if (!cur.parentNode) break;
            cur = nodes.find((n) => n.id === cur.parentNode);
          }
          if (!inPhase || !inBlock) return false;
        }
        if (listFilterSubtitle.length > 0) {
          const node = nodes.find((n) => n.id === t.id);
          const sub = node?.data.subtitle || '';
          if (!listFilterSubtitle.includes(sub)) return false;
        }
        if (listFilterDetails.length > 0) {
          const node = nodes.find((n) => n.id === t.id);
          const det = node?.data.details || '';
          if (!listFilterDetails.includes(det)) return false;
        }
        if (hideComplete) {
          const node = nodes.find((n) => n.id === t.id);
          if ((node?.data.percentComplete ?? 0) >= 100) return false;
        }
        return true;
      })
      .sort((a, b) => a.start.localeCompare(b.start));
  }, [scheduledTasks, listFilterPerson, listFilterPhase, listFilterBlock, listFilterSubtitle, listFilterDetails, hideComplete, nodes]);

  const blA = baselines.find((b) => b.id === baselineA);
  const blB = baselines.find((b) => b.id === baselineB);

  const phases = nodes.filter((n) => n.id.startsWith('phase-'));
  const blocks = nodes.filter((n) => n.id.startsWith('block-'));
  const blocksInPhase = (phaseId: string) =>
    blocks.filter((b) => {
      let cur: typeof b | undefined = b;
      while (cur && cur.parentNode) {
        if (cur.parentNode === phaseId) return true;
        cur = nodes.find((n) => n.id === cur.parentNode);
      }
      return false;
    });
  const today = todayStr();
  const workDays = nextWorkDays(5);

  const { minDate, maxDate, totalDays, dayLabels } = useMemo(() => {
    const today = todayStr();
    // Daily: yesterday + today + tomorrow (working days only)
    if (swimMode === 'daily') {
      const center = addWorking(today, dayOffset);
      const yesterday = prevWorkingDay(center);
      const tomorrow = addWorking(center, 1);
      const start = yesterday;
      const end = tomorrow;
      const allDays = [yesterday, center, tomorrow];
      const total = Math.max(daysBetween(start, end), 1);
      return { minDate: start, maxDate: end, totalDays: total, dayLabels: allDays };
    }
    // Month: next 30 calendar days
    if (swimMode === 'month') {
      const start = today;
      const end = addDays(today, 30);
      const allDays = getDaysInRange(start, end);
      const total = Math.max(daysBetween(start, end), 1);
      return { minDate: start, maxDate: end, totalDays: total, dayLabels: allDays };
    }
    // Weekly: next 5 working days + 1 extra day
    if (swimMode === 'weekly') {
      const base = addWorking(today, dayOffset);
      const work: string[] = [];
      let d = new Date(base + 'T00:00:00');
      while (work.length < 6) {
        const ds = d.toISOString().slice(0, 10);
        if (!isNonWorking(ds)) work.push(ds);
        d.setDate(d.getDate() + 1);
      }
      const start = work[0] || base;
      const end = work[work.length - 1] || addWorking(start, 5);
      const allDays = getDaysInRange(start, end);
      const total = Math.max(daysBetween(start, end), 1);
      return { minDate: start, maxDate: end, totalDays: total, dayLabels: allDays };
    }
    // Package: full range + 1 extra day so the last data is always visible
    const all = filteredScheduled;
    if (all.length === 0) {
      const t = today;
      const end = addWorking(t, 21);
      return { minDate: t, maxDate: end, totalDays: daysBetween(t, end), dayLabels: [] };
    }
    const min = all.reduce((m, t) => (t.start < m ? t.start : m), all[0].start);
    let max = all.reduce((m, t) => (t.finish > m ? t.finish : m), all[0].finish);
    max = addWorking(max, 1); // one extra day
    const total = Math.max(daysBetween(min, max), 1);
    const allDays = getDaysInRange(min, max);
    const step = total <= 14 ? 1 : total <= 40 ? 2 : total <= 90 ? 5 : 10;
    const labels = allDays.filter((_, i) => i % step === 0 || i === allDays.length - 1);
    return { minDate: min, maxDate: max, totalDays: total, dayLabels: labels };
  }, [filteredScheduled, swimMode, dayOffset]);

  const criticalPathIds = useMemo(() => {
    if (!showCriticalPath) return new Set<string>();
    const visible = new Set(filteredScheduled.map((t) => t.id));
    // Use the same expanded predecessor relationships the scheduler uses
    // (includes block-level and work-package-level links expanded to tasks)
    const preds: Record<string, string[]> = {};
    filteredScheduled.forEach((t) => (preds[t.id] = []));
    // Rebuild expanded preds from edges the same way the scheduler does
    const getTasksInside = (nodeId: string): string[] => {
      const direct = nodes.filter((n) => n.parentNode === nodeId);
      const tasks = direct.filter((n) => n.id.startsWith('task-')).map((n) => n.id);
      return tasks.concat(direct.flatMap((c) => getTasksInside(c.id)));
    };
    for (const e of edges) {
      if ((e.data as any)?.kind === 'priority') continue;
      const predTasks = e.source.startsWith('task-') ? [e.source] : getTasksInside(e.source);
      const succTasks = e.target.startsWith('task-') ? [e.target] : getTasksInside(e.target);
      for (const succ of succTasks) {
        if (!visible.has(succ)) continue;
        for (const pred of predTasks) {
          if (succ !== pred && visible.has(pred)) {
            preds[succ] = preds[succ] || [];
            if (!preds[succ].includes(pred)) preds[succ].push(pred);
          }
        }
      }
    }
    const duration: Record<string, number> = {};
    filteredScheduled.forEach((t) => {
      duration[t.id] = Math.max(1, daysBetween(t.start, t.finish) + 1);
    });
    const longest: Record<string, number> = {};
    const via: Record<string, string | null> = {};
    const visit = (id: string, visiting = new Set<string>()): number => {
      if (longest[id] != null) return longest[id];
      if (visiting.has(id)) return 0;
      const next = new Set(visiting);
      next.add(id);
      let best = 0;
      let bestPred: string | null = null;
      for (const p of preds[id] || []) {
        if (!visible.has(p)) continue;
        const d = visit(p, next);
        if (d > best) { best = d; bestPred = p; }
      }
      longest[id] = best + duration[id];
      via[id] = bestPred;
      return longest[id];
    };
    let maxId = '';
    let maxLen = 0;
    for (const t of filteredScheduled) {
      const d = visit(t.id);
      if (d > maxLen) { maxLen = d; maxId = t.id; }
    }
    const path = new Set<string>();
    let cur: string | null = maxId;
    while (cur) {
      path.add(cur);
      cur = via[cur] || null;
    }
    return path;
  }, [showCriticalPath, filteredScheduled, edges, nodes]);


  const tabStyle = (active: boolean) => ({
    background: active ? '#4a6cf7' : undefined,
    color: active ? 'white' : undefined,
    fontWeight: active ? 'bold' as const : 'normal' as const,
    border: active ? '1px solid #3b5bdb' : undefined,
  });

  const baselineSummary = useMemo(() => {
    if (!blA || !blB) return null;
    const matchesFilter = (taskId: string) => {
      if (!listFilterPhase && listFilterBlock.length === 0) return true;
      let cur = nodes.find((n) => n.id === taskId);
      let inPhase = !listFilterPhase;
      let inBlock = listFilterBlock.length === 0;
      while (cur) {
        if (listFilterPhase && cur.id === listFilterPhase) inPhase = true;
        if (listFilterBlock.length > 0 && listFilterBlock.includes(cur.id)) inBlock = true;
        if (!cur.parentNode) break;
        cur = nodes.find((n) => n.id === cur.parentNode);
      }
      return inPhase && inBlock;
    };
    const aTasks = blA.tasks.filter((t) => matchesFilter(t.id));
    const bTasks = blB.tasks.filter((t) => matchesFilter(t.id));
    const aHours = aTasks.reduce((s, t) => s + t.hours, 0);
    const bHours = bTasks.reduce((s, t) => s + t.hours, 0);
    const aFinish = aTasks.reduce((m, t) => (t.finish > m ? t.finish : m), aTasks[0]?.finish || '');
    const bFinish = bTasks.reduce((m, t) => (t.finish > m ? t.finish : m), bTasks[0]?.finish || '');
    const aCost = aTasks.reduce((s, t) => {
      const person = people.find((p) => p.id === t.personId);
      const rate = getRate(t.personId);
      const node = nodes.find((n) => n.id === t.id);
      return s + getTaskCost(node, person, rate, t.hours);
    }, 0);
    const bCost = bTasks.reduce((s, t) => {
      const person = people.find((p) => p.id === t.personId);
      const rate = getRate(t.personId);
      const node = nodes.find((n) => n.id === t.id);
      return s + getTaskCost(node, person, rate, t.hours);
    }, 0);
    return {
      aHours,
      bHours,
      hoursDelta: bHours - aHours,
      aFinish,
      bFinish,
      finishDelta: aFinish && bFinish ? daysBetween(aFinish, bFinish) : 0,
      aCost,
      bCost,
      costDelta: bCost - aCost,
    };
  }, [blA, blB, people, listFilterPhase, listFilterBlock, nodes]);

  const openDelete = (type: 'node' | 'edge' | 'baseline' | 'person', id?: string) => {
    setDeleteConfirm({ type, id });
  };

  return (
    <ErrorBoundary>
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <header style={{ padding: '8px 16px', background: '#1e293b', color: 'white', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <strong>Project Tracker</strong>
          <span style={{ fontSize: 11, opacity: 0.7 }}>{APP_VERSION}</span>
          <div ref={fileMenuRef} style={{ position: 'relative' }}>
            <button onClick={() => setFileMenuOpen((o) => !o)}>File</button>
            {fileMenuOpen && (
              <div style={{ position: 'absolute', top: '100%', left: 0, background: 'white', color: 'black', border: '1px solid #ccc', borderRadius: 4, minWidth: 160, zIndex: 100, boxShadow: '0 2px 8px rgba(0,0,0,0.15)' }}>
                <div style={{ padding: '8px 12px', cursor: 'pointer' }} onClick={() => { manualSave(); setFileMenuOpen(false); }}>Save Local</div>
                <div style={{ padding: '8px 12px', cursor: 'pointer' }} onClick={() => { saveToFile(); setFileMenuOpen(false); }}>Save to File</div>
                <div style={{ padding: '8px 12px', cursor: 'pointer' }} onClick={() => { fileInputRef.current?.click(); setFileMenuOpen(false); }}>Open File</div>
              </div>
            )}
          </div>
          <input ref={fileInputRef} type="file" accept=".json" style={{ display: 'none' }} onChange={openFromFile} />
          <button style={tabStyle(view === 'diagram')} onClick={() => setView('diagram')}>Diagram</button>
          <button style={tabStyle(view === 'swim')} onClick={() => setView('swim')}>Swim Lanes</button>
          <button style={tabStyle(view === 'list')} onClick={() => setView('list')}>Tasks</button>
          <button style={tabStyle(view === 'templates')} onClick={() => setView('templates')}>Templates</button>
          <button style={tabStyle(view === 'people')} onClick={() => setView('people')}>People</button>
          <button style={tabStyle(view === 'departments')} onClick={() => setView('departments')}>Departments</button>
          <button style={tabStyle(view === 'holidays')} onClick={() => setView('holidays')}>Holidays</button>
          <button onClick={addPhase}>+ Work Package</button>
          <button onClick={addBlock}>+ Block</button>
          <span style={{ marginLeft: 8, fontSize: 12 }}>Link:</span>
          <button onClick={() => setLinkMode('predecessor')} style={{ fontWeight: linkMode === 'predecessor' ? 'bold' : 'normal' }}>Predecessor</button>
          <button onClick={() => setLinkMode('priority')} style={{ fontWeight: linkMode === 'priority' ? 'bold' : 'normal' }}>Priority</button>
          <button onClick={undo} disabled={history.length === 0}>Undo</button>
          <button
            onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              doDeleteSelected();
            }}
            disabled={!selectedId && !selectedEdgeId}
            style={{ background: '#dc2626', color: 'white' }}
          >
            Delete
          </button>
          <button onClick={() => runAutoAssign(false)}>Auto Assign</button>
          <button onClick={() => runAutoAssign(true)}>Reassign All</button>
          <button onClick={() => { setBaselineName(`Baseline ${baselines.length + 1}`); setBaselineModal(true); }}>Cut Baseline</button>
          <button onClick={clearSaved} style={{ marginLeft: 8, background: '#dc2626', color: 'white' }}>Clear Saved</button>
          <span style={{ marginLeft: 'auto' }}>Total Cost: ${totalCost.toFixed(0)}</span>
        </header>

        {view === 'diagram' && (
          <div style={{ flex: 1, display: 'flex' }}>
            <div style={{ flex: 1 }}>
              <div style={{ padding: '4px 8px', background: '#f1f5f9', fontSize: 13 }}>
                Drag from a handle on the first item (Predecessor) to a handle on the second (Successor). Arrow points to Successor. Same type only; tasks same block, blocks same work package. Ctrl+Z to undo. Delete/Backspace to remove selected.
              </div>
              <div ref={flowRef} style={{ width: '100%', height: '100%' }}>
              <ReactFlow
                nodes={displayNodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                onNodeClick={(_, node) => { setSelectedId(node.id); setSelectedEdgeId(null); }}
                onEdgeClick={(_, edge) => { setSelectedEdgeId(edge.id); setSelectedId(null); }}
                onPaneClick={(e) => {
                  setSelectedId(null);
                  setSelectedEdgeId(null);
                  if (flowRef.current) {
                    const rect = flowRef.current.getBoundingClientRect();
                    setLastClickPos({ x: e.clientX - rect.left, y: e.clientY - rect.top });
                  }
                }}
                nodeTypes={nodeTypes}
                nodesResizable
                elevateEdgesOnSelect
                minZoom={0.05}
                maxZoom={2}
                fitView
                deleteKeyCode={null}
                selectionKeyCode={null}
                multiSelectionKeyCode={null}
                onKeyDown={(e) => {
                  const tag = (e.target as HTMLElement)?.tagName;
                  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
                    e.stopPropagation();
                  }
                }}
                {...({} as any)}
              >
                <Background />
                <Controls />
                <MiniMap />
              </ReactFlow>
              </div>
            </div>
            {selectedId && selectedNode && (
              <div style={{ width: 280, borderLeft: '1px solid #ddd', padding: 12, background: '#fafafa', overflow: 'auto' }} onMouseDown={(e) => e.stopPropagation()}>
                <h3>Selected</h3>
                {selectedId.startsWith('task-') && (
                  <p style={{ margin: '0 0 8px', fontSize: 12, color: '#475569' }}>
                    Work Package: {getWorkPackageName(selectedId) || '—'}
                  </p>
                )}
                <label>Name</label>
                <input
                  value={localLabel}
                  onChange={(e) => setLocalLabel(e.target.value)}
                  onBlur={() => { if (selectedId && localLabel !== getLiveLabel(selectedNode)) renameNode(selectedId, localLabel); }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ width: '100%', margin: '4px 0 12px' }}
                />
                {selectedId.startsWith('task-') && (
                  <>
                    <label>Subtitle (e.g. ECN number)</label>
                    <input
                      value={localSubtitle}
                      onChange={(e) => setLocalSubtitle(e.target.value)}
                      onBlur={() => { if (selectedId && localSubtitle !== (selectedNode.data.subtitle || '')) setSubtitle(selectedId, localSubtitle); }}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      placeholder="ECN222555"
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                    <label>Details</label>
                    <input
                      value={localDetails}
                      onChange={(e) => setLocalDetails(e.target.value)}
                      onBlur={() => { if (selectedId && localDetails !== (selectedNode.data.details || '')) setDetails(selectedId, localDetails); }}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      placeholder="Additional details"
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                  </>
                )}
                {selectedId.startsWith('task-') && (
                  <>
                    <label>% Complete</label>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={selectedNode.data.percentComplete ?? 0}
                      onChange={(e) => setPercent(selectedId, Number(e.target.value))}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                    <p style={{ fontSize: 13, margin: '4px 0 12px' }}>
                      Base Hours: {getLiveHours(selectedNode)} (set in Templates)<br />
                      Instances: {selectedNode.data.instances ?? 1}<br />
                      Duration Multiplier: {selectedNode.data.durationMultiplier ?? 1}<br />
                      Total Hours: {(getLiveHours(selectedNode) * (selectedNode.data.instances ?? 1) * (selectedNode.data.durationMultiplier ?? 1)).toFixed(2)}
                    </p>
                    <label>Notes</label>
                    <textarea
                      value={localNotes}
                      onChange={(e) => setLocalNotes(e.target.value)}
                      onBlur={() => { if (selectedId && localNotes !== (selectedNode.data.notes || '')) setNotes(selectedId, localNotes); }}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      placeholder="Status notes..."
                      style={{ width: '100%', height: 80, margin: '4px 0 12px', resize: 'vertical' }}
                    />
                    <div style={{ display: 'flex', gap: 4, margin: '4px 0 12px' }}>
                      <select id="propagateField" defaultValue="subtitle" style={{ flex: 1 }} onMouseDown={focusAndStop} onKeyDown={stopKey}>
                        <option value="subtitle">Subtitle</option>
                        <option value="details">Details</option>
                        <option value="notes">Notes</option>
                      </select>
                      <button
                        onClick={() => {
                          const sel = document.getElementById('propagateField') as HTMLSelectElement;
                          propagateDownChain(selectedId, (sel?.value || 'subtitle') as 'subtitle' | 'details' | 'notes');
                        }}
                        style={{ background: '#0ea5e9', color: 'white' }}
                      >
                        Propagate
                      </button>
                    </div>
                    <label>Task Allocation % (overrides person default)</label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      step="1"
                      value={selectedNode.data.allocation != null ? Math.round(selectedNode.data.allocation * 100) : ''}
                      onChange={(e) => {
                        const v = e.target.value;
                        setAllocation(selectedId, v === '' ? undefined : Math.max(1, Math.min(100, Number(v))) / 100);
                      }}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      placeholder={`default ${Math.round((people.find((p) => p.id === getEffectivePerson(selectedId))?.defaultAllocation ?? 1) * 100)}%`}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                    <label>Instances (how many of this task)</label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={selectedNode.data.instances ?? 1}
                      onChange={(e) => setInstances(selectedId, Number(e.target.value))}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                    <label>Duration Multiplier (this task only)</label>
                    <input
                      type="number"
                      min="0.1"
                      step="0.1"
                      value={selectedNode.data.durationMultiplier ?? 1}
                      onChange={(e) => setDurationMultiplier(selectedId, Number(e.target.value))}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                    <label>Parallel Instances (CCB approval simulation only)</label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={selectedNode.data.parallelInstances ?? 1}
                      onChange={(e) => setParallelInstances(selectedId, Number(e.target.value))}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                    <label>Earliest Start Date (optional, defaults to now)</label>
                    <input
                      type="date"
                      value={selectedNode.data.startDate || ''}
                      onChange={(e) => setStartDate(selectedId, e.target.value || undefined)}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                  </>
                )}
                <label>Assign Person</label>
                <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={selectedNode.data.personId || ''} onChange={(e) => assignPerson(selectedId, e.target.value || undefined)} style={{ width: '100%', margin: '4px 0 8px' }}>
                  <option value="">— none —</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
                <p style={{ fontSize: 12 }}>
                  Effective: {people.find((p) => p.id === getEffectivePerson(selectedId))?.name ?? 'none'}<br />
                  % Complete: {getPercentComplete(selectedId)}%
                </p>
                {selectedId.startsWith('block-') && (
                  <>
                    <label>Lag Days (working days after predecessor)</label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={selectedNode.data.lagDays ?? 0}
                      onChange={(e) => setLagDays(selectedId, Number(e.target.value))}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: '100%', margin: '4px 0 12px' }}
                    />
                  </>
                )}
                {(selectedId.startsWith('block-') || selectedId.startsWith('phase-')) && (
                  <>
                    <h4>Add Task</h4>
                    {templates.map((tmpl) => (
                      <button key={tmpl.id} style={{ display: 'block', width: '100%', margin: '4px 0', textAlign: 'left' }} onClick={() => addFromTemplate(tmpl, selectedId)}>
                        + {tmpl.name} ({tmpl.estimatedHours}h)
                      </button>
                    ))}
                    {templateWorkflows.length > 0 && (
                      <>
                        <h4 style={{ marginTop: 12 }}>Add Workflow</h4>
                        {templateWorkflows.map((wf) => (
                          <button key={wf.id} style={{ display: 'block', width: '100%', margin: '4px 0', textAlign: 'left', background: '#dbeafe' }} onClick={() => addWorkflow(wf, selectedId)}>
                            + {wf.name} ({wf.templateIds.length} tasks)
                          </button>
                        ))}
                      </>
                    )}
                  </>
                )}
                <button
                  onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                  onClick={(e) => { e.stopPropagation(); e.preventDefault(); doDeleteSelected(); }}
                  style={{ marginTop: 12, background: '#dc2626', color: 'white', width: '100%' }}
                >
                  Delete Selected
                </button>
              </div>
            )}
            {selectedEdgeId && (
              <div style={{ width: 280, borderLeft: '1px solid #ddd', padding: 12, background: '#fafafa' }}>
                <h3>Selected Link</h3>
                <p style={{ fontSize: 13, margin: '4px 0 8px' }}>
                  Type: {(() => {
                    const e = edges.find((ed) => ed.id === selectedEdgeId);
                    return (e?.data as any)?.kind === 'priority' ? 'Priority' : 'Predecessor';
                  })()}
                </p>
                <p>Predecessor → Successor link selected. Arrow points to Successor.</p>
                <button
                  onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                  onClick={(e) => { e.stopPropagation(); e.preventDefault(); doDeleteSelected(); }}
                  style={{ marginTop: 12, background: '#dc2626', color: 'white', width: '100%' }}
                >
                  Delete Link
                </button>
              </div>
            )}
          </div>
        )}

        {view === 'swim' && (
          <div style={{ flex: 1, padding: 16, overflow: 'auto' }}>
            <h2>
              Swim Lanes —{' '}
              {swimMode === 'daily' && `Yesterday / Today / Tomorrow`}
              {swimMode === 'weekly' && `Next 5 Work Days`}
              {swimMode === 'package' && 'Whole Package'}
              {swimMode === 'month' && 'Next 30 Days'}
            </h2>
            <div style={{ marginBottom: 12, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <span>View:</span>
              <button onClick={() => setSwimMode('package')} style={{ fontWeight: swimMode === 'package' ? 'bold' : 'normal' }}>Whole Package</button>
              <button onClick={() => setSwimMode('daily')} style={{ fontWeight: swimMode === 'daily' ? 'bold' : 'normal' }}>Daily (Yest/Today/Tom)</button>
              <button onClick={() => setSwimMode('weekly')} style={{ fontWeight: swimMode === 'weekly' ? 'bold' : 'normal' }}>Weekly (Next 5 Work Days)</button>
              {(swimMode === 'daily' || swimMode === 'weekly') && (
                <>
                  <button onClick={() => setDayOffset((o) => o - 1)} title="Shift back one day">◀</button>
                  <button onClick={() => setDayOffset(0)} title="Reset to today" style={{ fontSize: 11 }}>Today</button>
                  <button onClick={() => setDayOffset((o) => o + 1)} title="Shift forward one day">▶</button>
                </>
              )}
              <button onClick={() => setSwimMode('month')} style={{ fontWeight: swimMode === 'month' ? 'bold' : 'normal' }}>30 Days</button>
              <button onClick={() => setSwimMode('blocks')} style={{ fontWeight: swimMode === 'blocks' ? 'bold' : 'normal' }}>By Block</button>
              <button onClick={() => setSwimMode('subtitles')} style={{ fontWeight: swimMode === 'subtitles' ? 'bold' : 'normal' }}>By Subtitle</button>
              <button onClick={() => setSwimMode('details')} style={{ fontWeight: swimMode === 'details' ? 'bold' : 'normal' }}>By Details</button>
              <button onClick={() => setStaggerTasks((s) => !s)} style={{ fontWeight: staggerTasks ? 'bold' : 'normal', marginLeft: 12 }}>
                {staggerTasks ? 'Staggered' : 'Single Line'}
              </button>
              <button onClick={() => setShowCriticalPath((s) => !s)} style={{ fontWeight: showCriticalPath ? 'bold' : 'normal', marginLeft: 8 }}>
                {showCriticalPath ? 'Critical Path On' : 'Critical Path'}
              </button>
              <button onClick={() => setShowPredLinks((s) => !s)} style={{ fontWeight: showPredLinks ? 'bold' : 'normal' }}>
                {showPredLinks ? 'Pred Links On' : 'Pred Links'}
              </button>
              <button onClick={() => setLargeBars((s) => !s)} style={{ fontWeight: largeBars ? 'bold' : 'normal', marginLeft: 8 }}>
                {largeBars ? 'Large Bars On' : 'Large Bars'}
              </button>
              <button onClick={() => setShowBlocks((s) => !s)} style={{ fontWeight: showBlocks ? 'bold' : 'normal', marginLeft: 8 }}>
                {showBlocks ? 'Blocks On' : 'Blocks'}
              </button>
              <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={filterPerson} onChange={(e) => setFilterPerson(e.target.value)}>
                <option value="">All People</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={filterPhase} onChange={(e) => { setFilterPhase(e.target.value); setFilterBlock([]); }}>
                <option value="">All Work Packages</option>
                {phases.map((p) => <option key={p.id} value={p.id}>{p.data.label}</option>)}
              </select>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 120, textAlign: 'left' }}>
                  Blocks {filterBlock.length > 0 ? `(${filterBlock.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 140 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setFilterBlock([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {(filterPhase ? blocksInPhase(filterPhase) : blocks).map((b) => (
                    <label key={b.id} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={filterBlock.includes(b.id)} onChange={(e) => setFilterBlock(e.target.checked ? [...filterBlock, b.id] : filterBlock.filter((x) => x !== b.id))} /> {b.data.label}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 100, textAlign: 'left' }}>
                  Subtitles {filterSubtitle.length > 0 ? `(${filterSubtitle.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 120 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setFilterSubtitle([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {Array.from(new Set(nodes.filter((n) => {
                    if (!n.id.startsWith('task-') || !n.data.subtitle) return false;
                    if (filterBlock.length === 0) return true;
                    let cur = n;
                    while (cur) {
                      if (filterBlock.includes(cur.id)) return true;
                      if (!cur.parentNode) break;
                      cur = nodes.find((x) => x.id === cur.parentNode);
                    }
                    return false;
                  }).map((n) => n.data.subtitle!))).map((s) => (
                    <label key={s} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={filterSubtitle.includes(s)} onChange={(e) => setFilterSubtitle(e.target.checked ? [...filterSubtitle, s] : filterSubtitle.filter((x) => x !== s))} /> {s}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 100, textAlign: 'left' }}>
                  Details {filterDetails.length > 0 ? `(${filterDetails.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 140 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setFilterDetails([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {Array.from(new Set(nodes.filter((n) => {
                    if (!n.id.startsWith('task-') || !n.data.details) return false;
                    if (filterBlock.length === 0 && filterSubtitle.length === 0) return true;
                    if (filterSubtitle.length > 0 && !filterSubtitle.includes(n.data.subtitle || '')) return false;
                    if (filterBlock.length > 0) {
                      let cur = n;
                      let inBlock = false;
                      while (cur) {
                        if (filterBlock.includes(cur.id)) { inBlock = true; break; }
                        if (!cur.parentNode) break;
                        cur = nodes.find((x) => x.id === cur.parentNode);
                      }
                      if (!inBlock) return false;
                    }
                    return true;
                  }).map((n) => n.data.details!))).map((d) => (
                    <label key={d} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={filterDetails.includes(d)} onChange={(e) => setFilterDetails(e.target.checked ? [...filterDetails, d] : filterDetails.filter((x) => x !== d))} /> {d}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 100, textAlign: 'left' }}>
                  Tasks {filterTask.length > 0 ? `(${filterTask.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 140 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setFilterTask([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {nodes.filter((n) => {
                    if (!n.id.startsWith('task-')) return false;
                    if (filterBlock.length > 0) {
                      let cur = n;
                      let inBlock = false;
                      while (cur) {
                        if (filterBlock.includes(cur.id)) { inBlock = true; break; }
                        if (!cur.parentNode) break;
                        cur = nodes.find((x) => x.id === cur.parentNode);
                      }
                      if (!inBlock) return false;
                    }
                    if (filterSubtitle.length > 0 && !filterSubtitle.includes(n.data.subtitle || '')) return false;
                    return true;
                  }).map((n) => (
                    <label key={n.id} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={filterTask.includes(n.id)} onChange={(e) => setFilterTask(e.target.checked ? [...filterTask, n.id] : filterTask.filter((x) => x !== n.id))} /> {n.data.label}
                    </label>
                  ))}
                </div>
              </div>
            </div>
            {swimMode === 'weekly' && (
              <div style={{ marginBottom: 8, fontSize: 13, color: '#444' }}>
                Work days: {workDays.join(', ')}
              </div>
            )}
            <div style={{ display: 'flex', marginBottom: 4, fontSize: 10, color: '#666' }}>
              <div style={{ width: 160, flexShrink: 0 }} />
              <div style={{ flex: 1, position: 'relative', height: dayLabels.length > 0 ? 28 : 20, overflow: 'visible', paddingRight: 32 }}>
                {dayLabels.map((d) => {
                  const left = (daysBetween(minDate, d) / totalDays) * 100;
                  return (
                    <div
                      key={'hdr-line-' + d}
                      style={{
                        position: 'absolute',
                        left: `${left}%`,
                        top: 18,
                        bottom: -6,
                        width: 1,
                        background: d === today ? '#ef4444' : '#e2e8f0',
                        zIndex: 0,
                      }}
                    />
                  );
                })}
                {dayLabels.length > 0 ? (
                  dayLabels.map((d, i) => (
                    <span
                      key={d}
                      style={{
                        position: 'absolute',
                        left: `${(i / Math.max(dayLabels.length - 1, 1)) * 100}%`,
                        transform: 'translateX(-50%)',
                        fontSize: 9,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {d.slice(5)}
                    </span>
                  ))
                ) : (
                  <>
                    <span style={{ position: 'absolute', left: 0 }}>{minDate}</span>
                    <span style={{ position: 'absolute', right: 0 }}>{maxDate}</span>
                  </>
                )}
              </div>
            </div>
            <div ref={swimContainerRef} style={{ position: 'relative' }} onClick={(e) => {
              const t = e.target as HTMLElement;
              if (!t.closest('[data-task-bar]') && !t.closest('button') && !t.closest('input') && !t.closest('select')) {
                setSelectedId(null);
              }
            }}>
            <svg width="0" height="0" style={{ position: 'absolute' }}>
              <defs>
                <marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6 Z" fill="#64748b" />
                </marker>
              </defs>
            </svg>
            {(swimMode === 'blocks' || swimMode === 'subtitles' || swimMode === 'details'
              ? (() => {
                  const groups = new Map<string, { id: string; name: string; tasks: ScheduledTask[] }>();
                  for (const t of filteredScheduled) {
                    const node = nodes.find((n) => n.id === t.id);
                    let key = '';
                    let name = '';
                    if (swimMode === 'blocks') {
                      const blockId = node?.parentNode || '';
                      const block = nodes.find((n) => n.id === blockId);
                      key = blockId || 'no-block';
                      name = block?.data.label || 'No Block';
                    } else if (swimMode === 'subtitles') {
                      key = node?.data.subtitle || 'no-subtitle';
                      name = key === 'no-subtitle' ? '(no subtitle)' : key;
                    } else {
                      key = node?.data.details || 'no-details';
                      name = key === 'no-details' ? '(no details)' : key;
                    }
                    if (!groups.has(key)) groups.set(key, { id: key, name, tasks: [] });
                    groups.get(key)!.tasks.push(t);
                  }
                  return Array.from(groups.values()).map((g) => {
                    // Start at first open (not 100% complete) task; end at last task
                    const openTasks = g.tasks.filter((t) => {
                      const n = nodes.find((x) => x.id === t.id);
                      return (n?.data.percentComplete ?? 0) < 100;
                    });
                    const startSrc = openTasks.length > 0 ? openTasks : g.tasks;
                    const start = startSrc.reduce((m, t) => (t.start < m ? t.start : m), startSrc[0].start);
                    const finish = g.tasks.reduce((m, t) => (t.finish > m ? t.finish : m), g.tasks[0].finish);
                    const hours = g.tasks.reduce((s, t) => s + t.hours, 0);
                    const pct = Math.round(g.tasks.reduce((s, t) => s + t.pct, 0) / g.tasks.length);
                    // Build daySlices spanning the full start-to-finish range
                    const spanDays = Math.max(1, daysBetween(start, finish) + 1);
                    const daySlices = [];
                    for (let i = 0; i < spanDays; i++) {
                      daySlices.push({ date: addDays(start, i), hours: 8, offsetHours: 0, dayCapacity: 8 });
                    }
                    return {
                      id: g.id,
                      name: g.name,
                      departmentId: '',
                      tasks: [{
                        id: g.id,
                        label: g.name,
                        personId: undefined,
                        start,
                        finish,
                        hours,
                        pct,
                        workPackage: g.tasks[0].workPackage,
                        daySlices,
                      } as ScheduledTask],
                    };
                  });
                })()
              : [...people.filter((p) => !filterPerson || p.id === filterPerson), { id: '__unassigned__', name: 'Unassigned', departmentId: '' } as Person].map((p) => ({
                  id: p.id,
                  name: p.name,
                  departmentId: p.departmentId,
                  tasks: p.id === '__unassigned__' ? filteredScheduled.filter((t) => !t.personId) : (tasksByPerson[p.id] || []),
                }))
            ).map((row) => {
              const p = row;
              const rawTasks = row.tasks;
              if (p.id === '__unassigned__' && rawTasks.length === 0) return null;
              // Blocks view: one bar per block spanning its tasks
              const tasks = showBlocks
                ? (() => {
                    const byBlock = new Map<string, ScheduledTask[]>();
                    for (const t of rawTasks) {
                      const node = nodes.find((n) => n.id === t.id);
                      const blockId = node?.parentNode || t.id;
                      if (!byBlock.has(blockId)) byBlock.set(blockId, []);
                      byBlock.get(blockId)!.push(t);
                    }
                    return Array.from(byBlock.entries()).map(([blockId, ts]) => {
                      const block = nodes.find((n) => n.id === blockId);
                      // Start at first open (not 100% complete) task; end at last task
                      const openTasks = ts.filter((t) => {
                        const n = nodes.find((x) => x.id === t.id);
                        return (n?.data.percentComplete ?? 0) < 100;
                      });
                      const startSrc = openTasks.length > 0 ? openTasks : ts;
                      const start = startSrc.reduce((m, t) => (t.start < m ? t.start : m), startSrc[0].start);
                      const finish = ts.reduce((m, t) => (t.finish > m ? t.finish : m), ts[0].finish);
                      const hours = ts.reduce((s, t) => s + t.hours, 0);
                      const pct = Math.round(ts.reduce((s, t) => s + t.pct, 0) / ts.length);
                      // Build daySlices spanning the full range so the bar draws correctly
                      const spanDays = daysBetween(start, finish) + 1;
                      const daySlices = [];
                      for (let i = 0; i < spanDays; i++) {
                        const d = addDays(start, i);
                        daySlices.push({ date: d, hours: 8, offsetHours: 0, dayCapacity: 8 });
                      }
                      return {
                        id: blockId,
                        label: block?.data.label || ts[0].label,
                        personId: p.id === '__unassigned__' ? undefined : p.id,
                        start,
                        finish,
                        hours,
                        pct,
                        workPackage: ts[0].workPackage,
                        daySlices,
                      } as ScheduledTask;
                    });
                  })()
                : rawTasks;
              // Assign sub-lanes: staggered = overlapping tasks get their own row; single line = all on lane 0
              const laneOf: Record<string, number> = {};
              if (staggerTasks) {
                const lanes: { end: string }[] = [];
                const sorted = [...tasks].sort((a, b) => a.start.localeCompare(b.start));
                for (const t of sorted) {
                  let lane = 0;
                  while (lane < lanes.length && lanes[lane].end >= t.start) lane++;
                  if (lane === lanes.length) lanes.push({ end: t.finish });
                  else lanes[lane].end = t.finish;
                  laneOf[t.id] = lane;
                }
              } else {
                for (const t of tasks) laneOf[t.id] = 0;
              }
              const numLanes = staggerTasks ? Math.max(Object.values(laneOf).reduce((m, v) => Math.max(m, v), 0) + 1, 1) : 1;
              const laneStep = largeBars ? 48 : 26;
              const rowHeight = (largeBars ? 52 : 28) + (numLanes - 1) * laneStep;
              return (
                <div key={p.id} style={{ display: 'flex', marginBottom: 8, alignItems: 'flex-start' }}>
                  <div style={{ width: 160, flexShrink: 0, fontSize: 13, paddingRight: 8, paddingTop: 6 }}>
                    <strong>{p.name}</strong>
                    {swimMode !== 'blocks' && swimMode !== 'subtitles' && (
                      <div style={{ fontSize: 11, color: '#666' }}>
                        {p.departmentId ? `Dept ${departments.find((d) => d.id === p.departmentId)?.number}` : ''}
                      </div>
                    )}
                  </div>
                  <div style={{ flex: 1, position: 'relative', height: rowHeight, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 4, marginRight: 32 }}>
                    {dayLabels.map((d) => {
                      const left = (daysBetween(minDate, d) / totalDays) * 100;
                      return (
                        <div
                          key={'grid-' + d}
                          style={{
                            position: 'absolute',
                            left: `${left}%`,
                            top: 0,
                            bottom: 0,
                            width: 1,
                            background: d === today ? '#ef4444' : '#cbd5e1',
                            zIndex: 0,
                            pointerEvents: 'none',
                          }}
                        />
                      );
                    })}
                    {tasks.map((t, i) => {
                      const lane = laneOf[t.id] ?? 0;
                      const slices = t.daySlices && t.daySlices.length > 0
                        ? t.daySlices
                        : [{ date: t.start, hours: t.hours, offsetHours: 0, dayCapacity: 8 }];
                      const dayWidthPct = 100 / Math.max(totalDays, 1);
                      // Group consecutive working-day slices (gap > 1 calendar day = weekend/holiday)
                      const groups: typeof slices[] = [];
                      let cur: typeof slices = [];
                      for (let si = 0; si < slices.length; si++) {
                        if (si > 0 && daysBetween(slices[si - 1].date, slices[si].date) > 1) {
                          if (cur.length) groups.push(cur);
                          cur = [];
                        }
                        cur.push(slices[si]);
                      }
                      if (cur.length) groups.push(cur);
                      // Compute total working width for percent shading
                      let totalWorkWidth = 0;
                      for (const sl of slices) {
                        const fw = sl.dayCapacity > 0 ? sl.hours / sl.dayCapacity : 1;
                        totalWorkWidth += Math.max(fw * dayWidthPct, 0);
                      }
                      const shadeWidth = totalWorkWidth * (t.pct / 100);
                      let shadeRemaining = shadeWidth;
                      return (
                        <div key={t.id} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none' }}>
                          {slices.map((sl, si) => {
                            const dayIndex = daysBetween(minDate, sl.date);
                            const fracStart = sl.dayCapacity > 0 ? sl.offsetHours / sl.dayCapacity : 0;
                            const fracWidth = sl.dayCapacity > 0 ? sl.hours / sl.dayCapacity : 1;
                            const leftPct = dayIndex * dayWidthPct + fracStart * dayWidthPct;
                            const widthPct = Math.max(fracWidth * dayWidthPct, 0.4);
                            const thisShade = Math.min(shadeRemaining, widthPct);
                            shadeRemaining -= thisShade;
                            // Parallel stacking: render up to N stacked bars
                            const taskNode = nodes.find((n) => n.id === t.id);
                            const tmpl = templates.find((tp) => tp.id === taskNode?.data.templateId);
                            const parallel = Math.max(1, tmpl?.parallelInstances ?? taskNode?.data.parallelInstances ?? 1);
                            const stackCount = Math.min(parallel, Math.max(1, Math.ceil((t.hours || 1) / 8)));
                            const barH = largeBars ? 44 : 22;
                            const stackH = Math.max(4, Math.floor(barH / stackCount) - 1);
                            return (
                              <div
                                key={t.id + '-' + si}
                                data-task-bar
                                data-task-id={t.id}
                                title={(() => {
                                  const n = nodes.find((x) => x.id === t.id);
                                  const block = n ? nodes.find((x) => x.id === n.parentNode) : null;
                                  const pkg = n ? getWorkPackageName(n.id) : '';
                                  const sub = n?.data.subtitle || '';
                                  const det = n?.data.details || '';
                                  const notes = n?.data.notes || '';
                                  return `${t.label}\nWork Package: ${pkg || '—'}\nBlock: ${block?.data.label || '—'}\nSubtitle: ${sub || '—'}\nDetails: ${det || '—'}\nNotes: ${notes || '—'}\n${sl.date}: ${sl.hours.toFixed(1)}h\n${t.start} → ${t.finish}\n${t.hours}h total · ${t.pct}%`;
                                })()}
                                onClick={() => setSelectedId(t.id)}
                                style={{
                                  position: 'absolute',
                                  left: `${leftPct}%`,
                                  width: `${widthPct}%`,
                                  top: 4 + lane * (largeBars ? 48 : 26),
                                  height: largeBars ? 44 : 22,
                                  pointerEvents: 'none',
                                }}
                              >
                                {Array.from({ length: stackCount }).map((_, stk) => (
                                  <div
                                    key={t.id + '-' + si + '-stk-' + stk}
                                    title={(() => {
                                      const n = nodes.find((x) => x.id === t.id);
                                      const block = n ? nodes.find((x) => x.id === n.parentNode) : null;
                                      const pkg = n ? getWorkPackageName(n.id) : '';
                                      const sub = n?.data.subtitle || '';
                                      const det = n?.data.details || '';
                                      const notes = n?.data.notes || '';
                                      return `${t.label}\nWork Package: ${pkg || '—'}\nBlock: ${block?.data.label || '—'}\nSubtitle: ${sub || '—'}\nDetails: ${det || '—'}\nNotes: ${notes || '—'}\n${sl.date}: ${sl.hours.toFixed(1)}h\n${t.start} → ${t.finish}\n${t.hours}h total · ${t.pct}% · Parallel ${stk + 1}/${stackCount}`;
                                    })()}
                                    onClick={() => setSelectedId(t.id)}
                                    style={{
                                      position: 'absolute',
                                      left: 0,
                                      right: 0,
                                      top: stk * (stackH + 1),
                                      height: stackH,
                                      background: t.pct >= 100 ? 'transparent' : (selectedId === t.id ? '#1d4ed8' : (showCriticalPath && criticalPathIds.has(t.id) ? '#dc2626' : barColors[i % barColors.length])),
                                      outline: t.pct >= 100 ? '1px solid #000' : (showCriticalPath && criticalPathIds.has(t.id) ? '1px solid #7f1d1d' : (selectedId === t.id ? '1px solid #1e40af' : 'none')),
                                      borderRadius: 2,
                                      cursor: 'pointer',
                                      pointerEvents: 'auto',
                                    }}
                                  >
                                    {t.pct < 100 && thisShade > 0 && (
                                      <div
                                        style={{
                                          position: 'absolute',
                                          left: 0,
                                          top: 0,
                                          bottom: 0,
                                          width: `${(thisShade / widthPct) * 100}%`,
                                          background: 'rgba(0,0,0,0.35)',
                                          borderRadius: '2px 0 0 2px',
                                        }}
                                      />
                                    )}
                                  </div>
                                ))}
                              </div>
                            );
                          })}
                          {groups.map((grp, gi) => {
                            const gFirst = grp[0];
                            const gLast = grp[grp.length - 1];
                            const gStartIdx = daysBetween(minDate, gFirst.date);
                            const gEndIdx = daysBetween(minDate, gLast.date);
                            const gLeft = gStartIdx * dayWidthPct + (gFirst.dayCapacity > 0 ? gFirst.offsetHours / gFirst.dayCapacity : 0) * dayWidthPct;
                            const gRight = gEndIdx * dayWidthPct + (gLast.dayCapacity > 0 ? (gLast.offsetHours + gLast.hours) / gLast.dayCapacity : 1) * dayWidthPct;
                            const gWidth = Math.max(gRight - gLeft, 0.4);
                            return (
                              <div
                                key={t.id + '-lbl-' + gi}
                                style={{
                                  position: 'absolute',
                                  left: `${gLeft}%`,
                                  width: `${gWidth}%`,
                                  top: 4 + lane * (largeBars ? 48 : 26),
                                  height: largeBars ? 44 : 22,
                                  display: 'flex',
                                  alignItems: 'center',
                                  paddingLeft: 4,
                                  color: t.pct >= 100 ? '#000' : 'white',
                                  fontSize: largeBars ? 11 : 10,
                                  overflow: 'hidden',
                                  whiteSpace: 'nowrap',
                                  pointerEvents: 'none',
                                  zIndex: 2,
                                }}
                              >
                                <span style={{ lineHeight: largeBars ? '1.2' : 'normal' }}>
                                  {largeBars ? (
                                    <>
                                      <div>{t.label}</div>
                                      <div style={{ fontSize: 9, opacity: 0.9 }}>
                                        {t.workPackage || ''} · {(() => { const n = nodes.find((x) => x.id === t.id); const b = n ? nodes.find((x) => x.id === n.parentNode) : null; return b?.data.label || ''; })()} · {t.hours}h · {t.pct}%
                                      </div>
                                    </>
                                  ) : (
                                    <>{t.label} ({t.hours}h) {t.pct}%</>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {showPredLinks && (() => {
              const lines: { x1: number; y1: number; x2: number; y2: number; key: string }[] = [];
              for (const e of edges) {
                if ((e.data as any)?.kind === 'priority') continue;
                const a = linkPositions[e.source];
                const b = linkPositions[e.target];
                if (a && b) lines.push({ x1: a.xEnd, y1: a.y, x2: b.xStart, y2: b.y, key: e.id });
              }
              if (lines.length === 0) return null;
              return (
                <svg style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 5 }}>
                  {lines.map((ln) => (
                    <line key={ln.key} x1={ln.x1 + '%'} y1={ln.y1} x2={ln.x2 + '%'} y2={ln.y2} stroke="#475569" strokeWidth="1.5" markerEnd="url(#arrow)" />
                  ))}
                </svg>
              );
            })()}
            </div>
            {selectedId && nodes.find((n) => n.id === selectedId) && (
              <div style={{ position: 'sticky', bottom: 0, marginTop: 20, padding: 16, background: '#f1f5f9', borderRadius: 8, border: '1px solid #cbd5e1', zIndex: 10 }} onClick={(e) => e.stopPropagation()}>
                <h3 style={{ marginTop: 0 }}>Edit Task: {(() => { const n = nodes.find((n) => n.id === selectedId); return n ? getLiveLabel(n) : ''; })()}</h3>
                <div style={{ margin: '0 0 8px', fontSize: 13, color: '#475569', lineHeight: 1.5, wordBreak: 'break-word', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}>
                  <div>Work Package: {(() => { const n = nodes.find((n) => n.id === selectedId); return n ? getWorkPackageName(n.id) || '—' : '—'; })()}</div>
                  <div>Block: {(() => { const n = nodes.find((n) => n.id === selectedId); if (!n) return '—'; const b = nodes.find((x) => x.id === n.parentNode); return b?.data.label || '—'; })()}</div>
                  <div>Hours: {(() => { const n = nodes.find((n) => n.id === selectedId); return n ? (getLiveHours(n) * (n.data.instances ?? 1) * (n.data.durationMultiplier ?? 1)) : '—'; })()}</div>
                  {(() => { const n = nodes.find((n) => n.id === selectedId); const sub = n?.data.subtitle; return sub ? <div>Subtitle: {sub}</div> : null; })()}
                  {(() => { const n = nodes.find((n) => n.id === selectedId); const det = n?.data.details; return det ? <div>Details: {det}</div> : null; })()}
                  {(() => { const n = nodes.find((n) => n.id === selectedId); const notes = n?.data.notes; return notes ? <div>Notes: {notes}</div> : null; })()}
                </div>
                <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
                  {(() => {
                    const n = nodes.find((x) => x.id === selectedId);
                    if (!n) return null;
                    const block = nodes.find((x) => x.id === n.parentNode);
                    const pkg = getWorkPackageName(n.id);
                    const sub = n.data.subtitle || '';
                    const btns = [];
                    if (pkg) {
                      btns.push(
                        <button key="pkg" onClick={() => {
                          if (n.parentNode) {
                            const parent = nodes.find((x) => x.id === n.parentNode);
                            if (parent?.id.startsWith('phase-')) setFilterPhase(parent.id);
                            else if (parent?.parentNode) {
                              const gp = nodes.find((x) => x.id === parent.parentNode);
                              if (gp?.id.startsWith('phase-')) setFilterPhase(gp.id);
                            }
                          }
                        }} style={{ fontSize: 11, padding: '4px 8px', background: '#e0f2fe', border: '1px solid #7dd3fc', borderRadius: 4, cursor: 'pointer', whiteSpace: 'normal', wordBreak: 'break-word', maxWidth: 200 }}>
                          Filter to Package: {pkg}
                        </button>
                      );
                    }
                    if (block) {
                      btns.push(
                        <button key="block" onClick={() => setFilterBlock([block.id])} style={{ fontSize: 11, padding: '4px 8px', background: '#fef3c7', border: '1px solid #fcd34d', borderRadius: 4, cursor: 'pointer', whiteSpace: 'normal', wordBreak: 'break-word', maxWidth: 200 }}>
                          Filter to Block: {block.data.label}
                        </button>
                      );
                    }
                    if (sub) {
                      btns.push(
                        <button key="sub" onClick={() => setFilterSubtitle([sub])} style={{ fontSize: 11, padding: '4px 8px', background: '#dcfce7', border: '1px solid #86efac', borderRadius: 4, cursor: 'pointer', whiteSpace: 'normal', wordBreak: 'break-word', maxWidth: 200 }}>
                          Filter to Subtitle: {sub}
                        </button>
                      );
                    }
                    const det = n.data.details || '';
                    if (det) {
                      btns.push(
                        <button key="det" onClick={() => setFilterDetails([det])} style={{ fontSize: 11, padding: '4px 8px', background: '#f3e8ff', border: '1px solid #c4b5fd', borderRadius: 4, cursor: 'pointer', whiteSpace: 'normal', wordBreak: 'break-word', maxWidth: 200 }}>
                          Filter to Details: {det}
                        </button>
                      );
                    }
                    return btns.length > 0 ? btns : null;
                  })()}
                </div>
                <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  <div style={{ minWidth: 160 }}>
                    <label style={{ fontSize: 12, display: 'block' }}>Subtitle</label>
                    <textarea
                      value={localSubtitle}
                      onChange={(e) => setLocalSubtitle(e.target.value)}
                      onBlur={() => { if (selectedId && localSubtitle !== (nodes.find((n) => n.id === selectedId)?.data.subtitle || '')) setSubtitle(selectedId, localSubtitle); }}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      placeholder="ECN222555"
                      rows={2}
                      style={{ width: 160, resize: 'vertical', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit', fontSize: 13 }}
                    />
                  </div>
                  <div style={{ minWidth: 200 }}>
                    <label style={{ fontSize: 12, display: 'block' }}>Details</label>
                    <textarea
                      value={localDetails}
                      onChange={(e) => setLocalDetails(e.target.value)}
                      onBlur={() => { if (selectedId && localDetails !== (nodes.find((n) => n.id === selectedId)?.data.details || '')) setDetails(selectedId, localDetails); }}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      placeholder="Additional details"
                      rows={2}
                      style={{ width: 200, resize: 'vertical', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit', fontSize: 13 }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, display: 'block' }}>% Complete</label>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={nodes.find((n) => n.id === selectedId)?.data.percentComplete ?? 0}
                      onChange={(e) => setPercent(selectedId, Number(e.target.value))}
                      style={{ width: 80 }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, display: 'block' }}>Assign Person</label>
                    <select
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      onClick={(e) => e.stopPropagation()}
                      value={nodes.find((n) => n.id === selectedId)?.data.personId || ''}
                      onChange={(e) => assignPerson(selectedId, e.target.value || undefined)}
                      style={{ minWidth: 140 }}
                    >
                      <option value="">— none —</option>
                      {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 12, display: 'block' }}>Alloc %</label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      value={nodes.find((n) => n.id === selectedId)?.data.allocation != null ? Math.round((nodes.find((n) => n.id === selectedId)?.data.allocation ?? 0) * 100) : ''}
                      onChange={(e) => {
                        const v = e.target.value;
                        setAllocation(selectedId, v === '' ? undefined : Math.max(1, Math.min(100, Number(v))) / 100);
                      }}
                      placeholder="def"
                      style={{ width: 70 }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, display: 'block' }}>Earliest Start</label>
                    <input
                      type="date"
                      value={nodes.find((n) => n.id === selectedId)?.data.startDate || ''}
                      onChange={(e) => setStartDate(selectedId, e.target.value || undefined)}
                      onMouseDown={focusAndStop}
                      onKeyDown={stopKey}
                      style={{ width: 140 }}
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <label style={{ fontSize: 12, display: 'block' }}>Notes</label>
                    <textarea
                      value={localNotes}
                      onChange={(e) => setLocalNotes(e.target.value)}
                      onBlur={() => { if (selectedId && localNotes !== (nodes.find((n) => n.id === selectedId)?.data.notes || '')) setNotes(selectedId, localNotes); }}
                      placeholder="Status notes..."
                      rows={2}
                      style={{ width: '100%', resize: 'vertical', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit', fontSize: 13 }}
                    />
                  </div>
                  <button onClick={() => setSelectedId(null)} style={{ background: '#64748b', color: 'white' }}>Close</button>
                </div>
              </div>
            )}
          </div>
        )}

        {view === 'list' && (
          <div style={{ flex: 1, padding: 16, overflow: 'auto' }}>
            <h2>Tasks</h2>
            <div style={{ marginBottom: 12, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <button onClick={() => setListMode('current')} style={{ fontWeight: listMode === 'current' ? 'bold' : 'normal', padding: '6px 12px' }}>Current View</button>
              <button onClick={() => setListMode('compare')} style={{ fontWeight: listMode === 'compare' ? 'bold' : 'normal', padding: '6px 12px' }}>Compare Baselines</button>
              <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={listFilterPerson} onChange={(e) => setListFilterPerson(e.target.value)}>
                <option value="">All People</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={listFilterPhase} onChange={(e) => { setListFilterPhase(e.target.value); setListFilterBlock([]); }}>
                <option value="">All Work Packages</option>
                {phases.map((p) => <option key={p.id} value={p.id}>{p.data.label}</option>)}
              </select>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 120, textAlign: 'left' }}>
                  Blocks {listFilterBlock.length > 0 ? `(${listFilterBlock.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 140 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setListFilterBlock([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {(listFilterPhase ? blocksInPhase(listFilterPhase) : blocks).map((b) => (
                    <label key={b.id} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={listFilterBlock.includes(b.id)} onChange={(e) => setListFilterBlock(e.target.checked ? [...listFilterBlock, b.id] : listFilterBlock.filter((x) => x !== b.id))} /> {b.data.label}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 100, textAlign: 'left' }}>
                  Subtitles {listFilterSubtitle.length > 0 ? `(${listFilterSubtitle.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 120 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setListFilterSubtitle([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {Array.from(new Set(nodes.filter((n) => {
                    if (!n.id.startsWith('task-') || !n.data.subtitle) return false;
                    if (listFilterBlock.length === 0) return true;
                    let cur = n;
                    while (cur) {
                      if (listFilterBlock.includes(cur.id)) return true;
                      if (!cur.parentNode) break;
                      cur = nodes.find((x) => x.id === cur.parentNode);
                    }
                    return false;
                  }).map((n) => n.data.subtitle!))).map((s) => (
                    <label key={s} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={listFilterSubtitle.includes(s)} onChange={(e) => setListFilterSubtitle(e.target.checked ? [...listFilterSubtitle, s] : listFilterSubtitle.filter((x) => x !== s))} /> {s}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ position: 'relative', fontSize: 11 }}>
                <button onClick={(e) => { e.stopPropagation(); const el = e.currentTarget.nextSibling as HTMLElement; if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block'; }} style={{ minWidth: 100, textAlign: 'left' }}>
                  Details {listFilterDetails.length > 0 ? `(${listFilterDetails.length})` : ''} ▾
                </button>
                <div style={{ display: 'none', position: 'absolute', top: '100%', left: 0, background: 'white', border: '1px solid #ccc', borderRadius: 4, maxHeight: 200, overflow: 'auto', zIndex: 10, minWidth: 140 }}>
                  <div style={{ padding: 4, borderBottom: '1px solid #eee' }}><button onClick={() => setListFilterDetails([])} style={{ fontSize: 10 }}>Clear</button></div>
                  {Array.from(new Set(nodes.filter((n) => {
                    if (!n.id.startsWith('task-') || !n.data.details) return false;
                    if (listFilterBlock.length === 0 && listFilterSubtitle.length === 0) return true;
                    if (listFilterSubtitle.length > 0 && !listFilterSubtitle.includes(n.data.subtitle || '')) return false;
                    if (listFilterBlock.length > 0) {
                      let cur = n;
                      let inBlock = false;
                      while (cur) {
                        if (listFilterBlock.includes(cur.id)) { inBlock = true; break; }
                        if (!cur.parentNode) break;
                        cur = nodes.find((x) => x.id === cur.parentNode);
                      }
                      if (!inBlock) return false;
                    }
                    return true;
                  }).map((n) => n.data.details!))).map((d) => (
                    <label key={d} style={{ display: 'block', padding: '2px 6px', cursor: 'pointer' }}>
                      <input type="checkbox" checked={listFilterDetails.includes(d)} onChange={(e) => setListFilterDetails(e.target.checked ? [...listFilterDetails, d] : listFilterDetails.filter((x) => x !== d))} /> {d}
                    </label>
                  ))}
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                <input type="checkbox" checked={hideComplete} onChange={(e) => setHideComplete(e.target.checked)} />
                Hide 100% complete
              </label>
              <button
                onClick={() => {
                  const rows = [['Task', 'Work Package', 'Block', 'Person', 'Hours', '%', 'Alloc %', 'Notes', 'Start', 'Finish', 'Cost']];
                  filteredListTasks.forEach((t) => {
                    const person = people.find((p) => p.id === t.personId);
                    const rate = getRate(t.personId);
                    const node = nodes.find((n) => n.id === t.id);
                    const cost = getTaskCost(node, person, rate, t.hours);
                    let blockName = '';
                    let cur = node;
                    while (cur && cur.parentNode) {
                      const parent = nodes.find((n) => n.id === cur.parentNode);
                      if (parent && parent.id.startsWith('block-')) { blockName = parent.data.label || ''; break; }
                      cur = parent;
                    }
                    rows.push([
                      t.label || '',
                      t.workPackage || '',
                      blockName,
                      person?.name || '',
                      String(t.hours),
                      String(node?.data.percentComplete ?? 0),
                      node?.data.allocation != null ? String(Math.round(node.data.allocation * 100)) : '',
                      (node?.data.notes || '').replace(/"/g, '""'),
                      t.start,
                      t.finish,
                      cost.toFixed(0),
                    ]);
                  });
                  const csv = rows.map((r) => r.map((c) => '"' + c + '"').join(',')).join('\n');
                  const blob = new Blob([csv], { type: 'text/csv' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = 'tasks.csv';
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                Export CSV
              </button>
              {listMode === 'compare' && (
                <>
                  <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={baselineA} onChange={(e) => setBaselineA(e.target.value)}>
                    <option value="">— Baseline A —</option>
                    {baselines.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.date})</option>)}
                  </select>
                  <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={baselineB} onChange={(e) => setBaselineB(e.target.value)}>
                    <option value="">— Baseline B —</option>
                    {baselines.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.date})</option>)}
                  </select>
                </>
              )}
            </div>

            {listMode === 'current' ? (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: '#f1f5f9' }}>
                    <th style={{ textAlign: 'left', padding: 6 }}>Task</th>
                    <th style={{ textAlign: 'left', padding: 6 }}>Work Package</th>
                    <th style={{ textAlign: 'left', padding: 6 }}>Person</th>
                    <th style={{ textAlign: 'right', padding: 6 }}>Hours</th>
                    <th style={{ textAlign: 'right', padding: 6 }}>%</th>
                    <th style={{ textAlign: 'right', padding: 6 }}>Alloc %</th>
                    <th style={{ textAlign: 'left', padding: 6 }}>Details</th>
                    <th style={{ textAlign: 'left', padding: 6 }}>Notes</th>
                    <th style={{ textAlign: 'left', padding: 6 }}>Start</th>
                    <th style={{ textAlign: 'left', padding: 6 }}>Finish</th>
                    <th style={{ textAlign: 'right', padding: 6 }}>Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredListTasks.map((t) => {
                    const person = people.find((p) => p.id === t.personId);
                    const rate = getRate(t.personId);
                    const node = nodes.find((n) => n.id === t.id);
                    const cost = getTaskCost(node, person, rate, t.hours);
                    return (
                      <tr key={t.id} style={{ borderBottom: '1px solid #eee' }}>
                        <td style={{ padding: 6 }}>{t.label}</td>
                        <td style={{ padding: 6 }}>{t.workPackage || ''}</td>
                        <td style={{ padding: 6 }}>
                          <select
                            onMouseDown={focusAndStop}
                            onKeyDown={stopKey}
                            onClick={(e) => e.stopPropagation()}
                            value={node?.data.personId || ''}
                            onChange={(e) => assignPerson(t.id, e.target.value || undefined)}
                            style={{ width: 120 }}
                          >
                            <option value="">— none —</option>
                            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        </td>
                        <td style={{ padding: 6, textAlign: 'right' }}>{t.hours}</td>
                        <td style={{ padding: 6, textAlign: 'right' }}>
                          <input
                            type="number"
                            min="0"
                            max="100"
                            value={node?.data.percentComplete ?? 0}
                            onChange={(e) => setPercent(t.id, Number(e.target.value))}
                            style={{ width: 60, textAlign: 'right' }}
                          />
                        </td>
                        <td style={{ padding: 6, textAlign: 'right' }}>
                          <input
                            type="number"
                            min="1"
                            max="100"
                            value={node?.data.allocation != null ? Math.round(node.data.allocation * 100) : ''}
                            onChange={(e) => {
                              const v = e.target.value;
                              setAllocation(t.id, v === '' ? undefined : Math.max(1, Math.min(100, Number(v))) / 100);
                            }}
                            placeholder="def"
                            style={{ width: 60, textAlign: 'right' }}
                          />
                        </td>
                        <td style={{ padding: 6, maxWidth: 200 }}>
                          <input
                            value={node?.data.details || ''}
                            onChange={(e) => setDetails(t.id, e.target.value)}
                            placeholder="details..."
                            style={{ width: '100%', minWidth: 120 }}
                          />
                        </td>
                        <td style={{ padding: 6, maxWidth: 300 }}>
                          <textarea
                            value={node?.data.notes || ''}
                            onChange={(e) => setNotes(t.id, e.target.value)}
                            placeholder="notes..."
                            rows={2}
                            style={{ width: '100%', minWidth: 200, resize: 'vertical', whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13 }}
                          />
                        </td>
                        <td style={{ padding: 6 }}>{t.start}</td>
                        <td style={{ padding: 6 }}>{t.finish}</td>
                        <td style={{ padding: 6, textAlign: 'right' }}>${cost.toFixed(0)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <>
                {baselineSummary && (
                  <div style={{ marginBottom: 16, padding: 12, background: '#f1f5f9', borderRadius: 6, fontSize: 14 }}>
                    <strong>Baseline Comparison Summary</strong>
                    <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                      <div>Hours: A {baselineSummary.aHours}h → B {baselineSummary.bHours}h</div>
                      <div style={{ color: baselineSummary.hoursDelta > 0 ? '#dc2626' : baselineSummary.hoursDelta < 0 ? '#16a34a' : '#666' }}>
                        Δ Hours: {baselineSummary.hoursDelta > 0 ? '+' : ''}{baselineSummary.hoursDelta}h
                      </div>
                      <div></div>
                      <div>Complete: A {baselineSummary.aFinish || '—'}</div>
                      <div>Complete: B {baselineSummary.bFinish || '—'}</div>
                      <div style={{ color: baselineSummary.finishDelta > 0 ? '#dc2626' : baselineSummary.finishDelta < 0 ? '#16a34a' : '#666' }}>
                        Δ Finish: {baselineSummary.finishDelta > 0 ? '+' : ''}{baselineSummary.finishDelta} days
                      </div>
                      <div>Cost: A ${baselineSummary.aCost.toFixed(0)}</div>
                      <div>Cost: B ${baselineSummary.bCost.toFixed(0)}</div>
                      <div style={{ color: baselineSummary.costDelta > 0 ? '#dc2626' : baselineSummary.costDelta < 0 ? '#16a34a' : '#666' }}>
                        Δ Cost: {baselineSummary.costDelta > 0 ? '+' : ''}${baselineSummary.costDelta.toFixed(0)}
                      </div>
                    </div>
                  </div>
                )}
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ background: '#f1f5f9' }}>
                      <th style={{ textAlign: 'left', padding: 6 }}>Task</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>Person</th>
                      <th style={{ textAlign: 'right', padding: 6 }}>Hours</th>
                      <th style={{ textAlign: 'right', padding: 6 }}>%</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>Finish</th>
                      <th style={{ textAlign: 'right', padding: 6 }}>Cost</th>
                      {blA && blB && (
                        <>
                          <th style={{ textAlign: 'left', padding: 6 }}>A Finish</th>
                          <th style={{ textAlign: 'left', padding: 6 }}>B Finish</th>
                          <th style={{ textAlign: 'right', padding: 6 }}>Finish Δ</th>
                          <th style={{ textAlign: 'right', padding: 6 }}>A Cost</th>
                          <th style={{ textAlign: 'right', padding: 6 }}>B Cost</th>
                          <th style={{ textAlign: 'right', padding: 6 }}>Cost Δ</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredListTasks.map((t) => {
                      const person = people.find((p) => p.id === t.personId);
                      const rate = getRate(t.personId);
                      const node = nodes.find((n) => n.id === t.id);
                      const cost = getTaskCost(node, person, rate, t.hours);
                      const aTask = blA?.tasks.find((bt) => bt.id === t.id);
                      const bTask = blB?.tasks.find((bt) => bt.id === t.id);
                      const aCost = aTask ? getTaskCost(node, person, rate, aTask.hours) : 0;
                      const bCost = bTask ? getTaskCost(node, person, rate, bTask.hours) : 0;
                      const finishDelta = aTask && bTask ? daysBetween(aTask.finish, bTask.finish) : 0;
                      const costDelta = bCost - aCost;
                      return (
                        <tr key={t.id} style={{ borderBottom: '1px solid #eee' }}>
                          <td style={{ padding: 6 }}>{t.label}</td>
                          <td style={{ padding: 6 }}>{person?.name ?? '—'}</td>
                          <td style={{ padding: 6, textAlign: 'right' }}>{t.hours}</td>
                          <td style={{ padding: 6, textAlign: 'right' }}>{t.pct}%</td>
                          <td style={{ padding: 6 }}>{t.finish}</td>
                          <td style={{ padding: 6, textAlign: 'right' }}>${cost.toFixed(0)}</td>
                          {blA && blB && (
                            <>
                              <td style={{ padding: 6 }}>{aTask?.finish ?? '—'}</td>
                              <td style={{ padding: 6 }}>{bTask?.finish ?? '—'}</td>
                              <td style={{ padding: 6, textAlign: 'right', color: finishDelta > 0 ? '#dc2626' : finishDelta < 0 ? '#16a34a' : '#666' }}>
                                {aTask && bTask ? (finishDelta > 0 ? '+' : '') + finishDelta : '—'}
                              </td>
                              <td style={{ padding: 6, textAlign: 'right' }}>{aTask ? `$${aCost.toFixed(0)}` : '—'}</td>
                              <td style={{ padding: 6, textAlign: 'right' }}>{bTask ? `$${bCost.toFixed(0)}` : '—'}</td>
                              <td style={{ padding: 6, textAlign: 'right', color: costDelta > 0 ? '#dc2626' : costDelta < 0 ? '#16a34a' : '#666' }}>
                                {aTask && bTask ? (costDelta > 0 ? '+' : '') + `$${costDelta.toFixed(0)}` : '—'}
                              </td>
                            </>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </>
            )}

            {(() => {
              const filteredHours = filteredListTasks.reduce((s, t) => s + t.hours, 0);
              const filteredCost = filteredListTasks.reduce((s, t) => {
                const person = people.find((p) => p.id === t.personId);
                const rate = getRate(t.personId);
                const taskNode = nodes.find((n) => n.id === t.id);
                return s + getTaskCost(taskNode, person, rate, t.hours);
              }, 0);
              return (
                <p style={{ marginTop: 12 }}>
                  Filtered Hours: {filteredHours.toFixed(1)}h &nbsp;|&nbsp; Filtered Cost: ${filteredCost.toFixed(0)}
                  {(listFilterPhase || listFilterBlock.length > 0 || listFilterPerson || listFilterSubtitle.length > 0) ? ' (filtered)' : ''}
                </p>
              );
            })()}

            {baselines.length > 0 && (
              <div style={{ marginTop: 20 }}>
                <h3>Saved Baselines</h3>
                {baselines.map((b) => (
                  <div key={b.id} style={{ fontSize: 13, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 12, padding: '6px 8px', background: '#f8fafc', borderRadius: 4 }}>
                    <span style={{ flex: 1 }}>
                      <strong>{b.name}</strong> — created {b.date} ({b.tasks.length} tasks)
                    </span>
                    <button onClick={() => openDelete('baseline', b.id)} style={{ background: '#dc2626', color: 'white', fontSize: 12 }}>Delete</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {view === 'templates' && (
          <div style={{ flex: 1, padding: 16 }}>
            <h2>Task Templates</h2>
            <p style={{ fontSize: 13, color: '#555', marginBottom: 12 }}>
              Changing hours here updates every task that matches this template (by id or by name). Diagram, task list, cost, and schedule all follow.
            </p>
            {templates.map((tmpl) => (
              <div key={tmpl.id} style={{ marginBottom: 8 }}>
                <input
                  value={editingTemplate?.id === tmpl.id ? editingTemplate.name : tmpl.name}
                  onFocus={() => setEditingTemplate({ id: tmpl.id, name: tmpl.name, hours: String(tmpl.estimatedHours) })}
                  onChange={(e) => setEditingTemplate((prev) => prev && prev.id === tmpl.id ? { ...prev, name: e.target.value } : prev)}
                  onBlur={() => {
                    if (editingTemplate?.id === tmpl.id && editingTemplate.name !== tmpl.name) {
                      pushHistory();
                      setTemplates((ts) => ts.map((x) => x.id === tmpl.id ? { ...x, name: editingTemplate.name } : x));
                    }
                    setEditingTemplate(null);
                  }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                />
                <input
                  type="number"
                  step="0.25"
                  min="0"
                  value={editingTemplate?.id === tmpl.id ? editingTemplate.hours : tmpl.estimatedHours}
                  onFocus={() => setEditingTemplate({ id: tmpl.id, name: tmpl.name, hours: String(tmpl.estimatedHours) })}
                  onChange={(e) => setEditingTemplate((prev) => prev && prev.id === tmpl.id ? { ...prev, hours: e.target.value } : prev)}
                  onBlur={() => {
                    if (editingTemplate?.id === tmpl.id) {
                      const num = editingTemplate.hours === '' ? 0 : Number(editingTemplate.hours);
                      if (num !== tmpl.estimatedHours) {
                        pushHistory();
                        setTemplates((ts) => ts.map((x) => x.id === tmpl.id ? { ...x, estimatedHours: num } : x));
                      }
                    }
                    setEditingTemplate(null);
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  style={{ width: 80, marginLeft: 8 }}
                />
                hours
                <span style={{ marginLeft: 12, fontSize: 12 }}>Parallel:</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={tmpl.parallelInstances ?? 1}
                  onChange={(e) => { pushHistory(); setTemplates((ts) => ts.map((x) => x.id === tmpl.id ? { ...x, parallelInstances: Math.max(1, Number(e.target.value) || 1) } : x)); }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ width: 50, marginLeft: 4 }}
                  title="Parallel instances (CCB approval simulation only)"
                />
                <span style={{ marginLeft: 4, fontSize: 11, color: '#888' }}>(CCB approval simulation only)</span>
              </div>
            ))}
            <p style={{ fontSize: 12, color: '#888', marginTop: 4 }}>Parallel instances (CCB approval simulation only): allows this task to run even when the assignee is busy, up to the max count.</p>
            <button onClick={() => { pushHistory(); setTemplates((ts) => [...ts, { id: `tmpl-${Date.now()}`, name: 'New', estimatedHours: 8 }]); }}>+ Template</button>

            <h2 style={{ marginTop: 32 }}>Template Workflows</h2>
            <p style={{ fontSize: 13, color: '#555', marginBottom: 12 }}>
              A workflow is a reusable set of templates. In the diagram, select a block and click a workflow to drop all its tasks at once.
            </p>
            {templateWorkflows.map((wf) => (
              <div key={wf.id} style={{ border: '1px solid #e2e8f0', borderRadius: 6, padding: 12, marginBottom: 12 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                  <input
                    value={wf.name}
                    onChange={(e) => setTemplateWorkflows((wfs) => wfs.map((x) => x.id === wf.id ? { ...x, name: e.target.value } : x))}
                    onMouseDown={focusAndStop}
                    onKeyDown={stopKey}
                    style={{ fontWeight: 'bold', flex: 1 }}
                  />
                  <button onClick={() => setTemplateWorkflows((wfs) => wfs.filter((x) => x.id !== wf.id))} style={{ background: '#dc2626', color: 'white', fontSize: 12 }}>Delete</button>
                </div>
                <label style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={!!wf.linkPredecessors}
                    onChange={(e) => setTemplateWorkflows((wfs) => wfs.map((x) => x.id === wf.id ? { ...x, linkPredecessors: e.target.checked } : x))}
                  />
                  Auto-link predecessors (1 → 2 → 3...)
                </label>
                <div style={{ fontSize: 13, marginBottom: 6 }}>Templates (in order):</div>
                {wf.templateIds.map((tid, idx) => {
                  return (
                    <div key={idx} style={{ display: 'flex', gap: 4, alignItems: 'center', marginBottom: 4 }}>
                      <span style={{ fontSize: 12, color: '#888', width: 20 }}>{idx + 1}.</span>
                      <select
                        value={tid}
                        onChange={(e) => setTemplateWorkflows((wfs) => wfs.map((x) => {
                          if (x.id !== wf.id) return x;
                          const ids = [...x.templateIds];
                          ids[idx] = e.target.value;
                          return { ...x, templateIds: ids };
                        }))}
                        style={{ flex: 1 }}
                      >
                        <option value="">— select —</option>
                        {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                      <button onClick={() => setTemplateWorkflows((wfs) => wfs.map((x) => x.id === wf.id ? { ...x, templateIds: x.templateIds.filter((_, i) => i !== idx) } : x))} style={{ fontSize: 11 }}>×</button>
                    </div>
                  );
                })}
                <button onClick={() => setTemplateWorkflows((wfs) => wfs.map((x) => x.id === wf.id ? { ...x, templateIds: [...x.templateIds, ''] } : x))} style={{ fontSize: 12, marginTop: 4 }}>+ Add Template</button>
              </div>
            ))}
            <button onClick={() => setTemplateWorkflows((wfs) => [...wfs, { id: `wf-${Date.now()}`, name: 'New Workflow', templateIds: [] }])}>+ Workflow</button>

            <h2 style={{ marginTop: 32 }}>Groups</h2>
            <p style={{ fontSize: 13, color: '#555', marginBottom: 12 }}>
              Groups collect templates. People in a group get a priority (1 = primary). Auto Assign uses this to place people on tasks.
            </p>
            {groups.map((g) => (
              <div key={g.id} style={{ border: '1px solid #e2e8f0', borderRadius: 6, padding: 12, marginBottom: 12 }}>
                <input
                  value={g.name}
                  onChange={(e) => setGroups((gs) => gs.map((x) => x.id === g.id ? { ...x, name: e.target.value } : x))}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ fontWeight: 'bold', marginBottom: 8 }}
                />
                <div style={{ fontSize: 13, marginBottom: 6 }}>Templates:</div>
                {templates.map((tmpl) => (
                  <label key={tmpl.id} style={{ display: 'inline-block', marginRight: 12, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={g.templateIds.includes(tmpl.id)}
                      onChange={(e) => {
                        setGroups((gs) => gs.map((x) => {
                          if (x.id !== g.id) return x;
                          const ids = e.target.checked
                            ? [...x.templateIds, tmpl.id]
                            : x.templateIds.filter((id) => id !== tmpl.id);
                          return { ...x, templateIds: ids };
                        }));
                      }}
                    />
                    {tmpl.name}
                  </label>
                ))}
                <div style={{ fontSize: 13, marginTop: 8, marginBottom: 6 }}>People (priority 1 = primary):</div>
                {people.map((person) => {
                  const member = g.members.find((m) => m.personId === person.id);
                  return (
                    <div key={person.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={!!member}
                        onChange={(e) => {
                          setGroups((gs) => gs.map((x) => {
                            if (x.id !== g.id) return x;
                            const members = e.target.checked
                              ? [...x.members, { personId: person.id, priority: 1 }]
                              : x.members.filter((m) => m.personId !== person.id);
                            return { ...x, members };
                          }));
                        }}
                      />
                      <span style={{ width: 100 }}>{person.name}</span>
                      {member && (
                        <input
                          type="number"
                          min="1"
                          value={member.priority}
                          onChange={(e) => {
                            const v = Number(e.target.value) || 1;
                            setGroups((gs) => gs.map((x) => {
                              if (x.id !== g.id) return x;
                              return { ...x, members: x.members.map((m) => m.personId === person.id ? { ...m, priority: v } : m) };
                            }));
                          }}
                          onMouseDown={focusAndStop}
                          onKeyDown={stopKey}
                          style={{ width: 50 }}
                        />
                      )}
                    </div>
                  );
                })}
                <button
                  onClick={() => { pushHistory(); setGroups((gs) => gs.filter((x) => x.id !== g.id)); }}
                  style={{ marginTop: 8, background: '#dc2626', color: 'white', fontSize: 12 }}
                >
                  Delete Group
                </button>
              </div>
            ))}
            <button onClick={() => { pushHistory(); setGroups((gs) => [...gs, { id: `grp-${Date.now()}`, name: 'New Group', templateIds: [], members: [] }]); }}>+ Group</button>
          </div>
        )}

        {view === 'people' && (
          <div style={{ flex: 1, padding: 16 }}>
            <h2>People</h2>
            {people.map((p) => (
              <div key={p.id} style={{ marginBottom: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  value={p.name}
                  onChange={(e) => { pushHistory(); setPeople((ps) => ps.map((x) => x.id === p.id ? { ...x, name: e.target.value } : x)); }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ width: 120 }}
                />
                <select onMouseDown={focusAndStop} onKeyDown={stopKey} onClick={(e) => e.stopPropagation()} value={p.departmentId} onChange={(e) => { pushHistory(); setPeople((ps) => ps.map((x) => x.id === p.id ? { ...x, departmentId: e.target.value } : x)); }}>
                  {departments.map((d) => <option key={d.id} value={d.id}>Dept {d.number}</option>)}
                </select>
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={(p.defaultAllocation * 100).toFixed(0)}
                  onChange={(e) => { pushHistory(); setPeople((ps) => ps.map((x) => x.id === p.id ? { ...x, defaultAllocation: Number(e.target.value) / 100 } : x)); }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ width: 60 }}
                />
                <span>% alloc</span>
                <input type="date" value={p.startDate || ''} onChange={(e) => { pushHistory(); setPeople((ps) => ps.map((x) => x.id === p.id ? { ...x, startDate: e.target.value } : x)); }} />
                <span>start</span>
                <button onClick={() => openDelete('person', p.id)} style={{ background: '#dc2626', color: 'white', fontSize: 12 }}>Remove</button>
              </div>
            ))}
            <button onClick={() => { pushHistory(); setPeople((ps) => [...ps, { id: `p-${Date.now()}`, name: 'New', departmentId: departments[0]?.id || '', defaultAllocation: 1, startDate: todayStr() }]); }}>+ Person</button>
          </div>
        )}

        {view === 'departments' && (
          <div style={{ flex: 1, padding: 16 }}>
            <h2>Departments</h2>
            {departments.map((d) => (
              <div key={d.id} style={{ marginBottom: 10, display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  value={d.number}
                  onChange={(e) => { pushHistory(); setDepartments((ds) => ds.map((x) => x.id === d.id ? { ...x, number: e.target.value } : x)); }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ width: 80 }}
                />
                <span>rate $</span>
                <input
                  type="number"
                  value={d.rate}
                  onChange={(e) => { pushHistory(); setDepartments((ds) => ds.map((x) => x.id === d.id ? { ...x, rate: Number(e.target.value) } : x)); }}
                  onMouseDown={focusAndStop}
                  onKeyDown={stopKey}
                  style={{ width: 80 }}
                />
                /h
              </div>
            ))}
            <button onClick={() => { pushHistory(); setDepartments((ds) => [...ds, { id: `d-${Date.now()}`, number: '999', rate: 75 }]); }}>+ Department</button>
          </div>
        )}

        {view === 'holidays' && (
          <div style={{ flex: 1, padding: 16 }}>
            <h2>Custom Holidays</h2>
            <p style={{ fontSize: 13, color: '#666', marginBottom: 12 }}>Add dates (YYYY-MM-DD) that should be treated as non-working days, in addition to weekends and the built-in holidays.</p>
            {customHolidays.map((h, i) => (
              <div key={i} style={{ marginBottom: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="date"
                  value={h}
                  onChange={(e) => setCustomHolidays((hs) => hs.map((x, j) => j === i ? e.target.value : x))}
                  style={{ width: 160 }}
                />
                <button onClick={() => { pushHistory(); setCustomHolidays((hs) => hs.filter((_, j) => j !== i)); }} style={{ background: '#dc2626', color: 'white', fontSize: 12 }}>Remove</button>
              </div>
            ))}
            <button onClick={() => { pushHistory(); setCustomHolidays((hs) => [...hs, todayStr()]); }}>+ Holiday</button>
          </div>
        )}

        {baselineModal && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
            <div style={{ background: 'white', padding: 24, borderRadius: 8, minWidth: 300 }}>
              <h3>Cut Baseline</h3>
              <input
                value={baselineName}
                onChange={(e) => setBaselineName(e.target.value)}
                placeholder="Baseline name"
                style={{ width: '100%', padding: 8, margin: '12px 0' }}
                autoFocus
              />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button onClick={() => setBaselineModal(false)}>Cancel</button>
                <button onClick={confirmCutBaseline} style={{ background: '#4a6cf7', color: 'white' }}>Create</button>
              </div>
            </div>
          </div>
        )}

        {deleteConfirm && (
          <div
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div style={{ background: 'white', padding: 24, borderRadius: 8, minWidth: 280 }} onMouseDown={(e) => e.stopPropagation()}>
              <h3>Confirm Delete</h3>
              <p>
                {deleteConfirm.type === 'node' && 'Delete selected item and all children?'}
                {deleteConfirm.type === 'edge' && 'Delete selected link?'}
                {deleteConfirm.type === 'baseline' && 'Delete this baseline?'}
                {deleteConfirm.type === 'person' && 'Remove this person? Their assignments will be cleared.'}
              </p>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button
                  onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                  onClick={(e) => { e.stopPropagation(); e.preventDefault(); setDeleteConfirm(null); }}
                >
                  Cancel
                </button>
                <button
                  onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    performDelete(deleteConfirm.type, deleteConfirm.id);
                  }}
                  style={{ background: '#dc2626', color: 'white' }}
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </ErrorBoundary>
  );
}