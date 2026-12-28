import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Plus, Copy, Trash2, Settings2, Check } from 'lucide-react';
import { Scenario } from '../types';

interface ScenarioSwitcherProps {
  scenarios: Scenario[];
  currentScenarioId: string;
  onSwitch: (id: string) => void;
  onCreate: (name: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onDuplicate: (id: string) => void;
  onManage: () => void;
}

function fmtTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function ScenarioSwitcher({
  scenarios,
  currentScenarioId,
  onSwitch,
  onCreate,
  onRename,
  onDelete,
  onDuplicate,
  onManage,
}: ScenarioSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<'idle' | 'create' | 'rename'>('idle');
  const [inputValue, setInputValue] = useState('');
  const [targetId, setTargetId] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeAndFocus = () => {
    setOpen(false);
    setAction('idle');
    trigger.current?.focus();
  };

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setAction('idle');
      }
    };
    document.addEventListener('click', handleClick);
    return () => document.removeEventListener('click', handleClick);
  }, []);

  const current = scenarios.find((s) => s.id === currentScenarioId) ?? scenarios[0];

  const startCreate = (e: React.MouseEvent) => {
    e.stopPropagation();
    setAction('create');
    setInputValue(`场景 ${scenarios.length + 1}`);
    setTargetId(null);
  };

  const startRename = (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation();
    setAction('rename');
    setTargetId(id);
    setInputValue(name);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const val = inputValue.trim();
    if (!val) return;
    if (action === 'create') onCreate(val);
    else if (action === 'rename' && targetId) onRename(targetId, val);
    closeAndFocus();
  };

  return (
    <div className="relative shrink-0" ref={ref} onKeyDown={(event) => {
      if (event.key === 'Escape' && open && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        closeAndFocus();
      }
    }} onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
        setOpen(false);
        setAction('idle');
      }
    }}>
      <button
        ref={trigger}
        onClick={() => {
          setOpen((v) => !v);
          setAction('idle');
        }}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100/80 border border-slate-200/60 hover:bg-white text-sm text-slate-700 transition-colors"
        title="切换场景"
        aria-expanded={open}
      >
        <span className="text-slate-400">场景:</span>
        <span className="font-semibold text-slate-800 truncate max-w-40">{current?.name ?? '—'}</span>
        <ChevronDown className={`w-3.5 h-3.5 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-2 w-72 max-w-[calc(100vw-2rem)] max-h-[60vh] overflow-y-auto rounded-2xl bg-white border border-slate-100 shadow-xl p-2 z-50 animate-fadeInUp">
          <div className="px-3 py-1.5 text-xs font-medium text-slate-600">场景</div>
          {scenarios.map((s) => (
            <div
              key={s.id}
              className={`flex items-center gap-2 px-2 rounded-xl hover:bg-indigo-50 transition-colors ${
                s.id === currentScenarioId ? 'bg-indigo-50/60' : ''
              }`}
            >
              {action === 'rename' && targetId === s.id ? (
                <form onSubmit={submit} className="flex-1 py-2">
                  <input
                    autoFocus
                    aria-label="重命名场景"
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    className="w-full px-2 py-1 border border-indigo-300 rounded-lg text-sm focus-ring"
                  />
                </form>
              ) : (
                <>
                  <button
                    aria-current={s.id === currentScenarioId ? 'true' : undefined}
                    aria-label={`切换到场景「${s.name}」`}
                    title={s.name}
                    onClick={() => { onSwitch(s.id); closeAndFocus(); }}
                    className="flex flex-1 min-w-0 items-center gap-1 py-2 text-left rounded-md"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-slate-800">{s.name}</span>
                      <span className="block text-xs text-slate-600">{fmtTime(s.updatedAt)}</span>
                    </span>
                    {s.id === currentScenarioId && <Check className="w-4 h-4 text-indigo-600" />}
                  </button>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={(e) => startRename(e, s.id, s.name)}
                      className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-600"
                      title="重命名"
                      aria-label={`重命名场景「${s.name}」`}
                    >
                      <Settings2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDuplicate(s.id);
                      }}
                      className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-600"
                      title="复制"
                      aria-label={`复制场景「${s.name}」`}
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (window.confirm(`确定删除场景「${s.name}」？此操作不可恢复。`)) {
                          onDelete(s.id);
                          closeAndFocus();
                        }
                      }}
                      disabled={scenarios.length <= 1}
                      className="p-1 rounded hover:bg-red-50 text-slate-400 hover:text-red-500 disabled:opacity-30 disabled:cursor-not-allowed"
                      title="删除"
                      aria-label={`删除场景「${s.name}」`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </>
              )}
            </div>
          ))}
          <div className="border-t border-slate-100 my-1.5" />
          {action === 'create' ? (
            <form onSubmit={submit} className="px-2 py-1">
              <input
                autoFocus
                aria-label="新场景名称"
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                className="w-full px-2 py-1.5 border border-indigo-300 rounded-lg text-sm focus-ring"
              />
            </form>
          ) : (
            <div className="flex gap-1 px-1">
              <button
                onClick={startCreate}
                className="flex items-center gap-1 px-2 py-1.5 rounded-lg text-sm text-indigo-600 hover:bg-indigo-50 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                新建场景
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  closeAndFocus();
                  onManage();
                }}
                className="ml-auto flex items-center gap-1 px-2 py-1.5 rounded-lg text-sm text-slate-500 hover:bg-slate-100 transition-colors"
              >
                <Settings2 className="w-3.5 h-3.5" />
                管理场景
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
