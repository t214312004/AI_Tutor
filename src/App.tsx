import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  CalendarDays,
  Camera,
  CameraOff,
  Check,
  ChevronRight,
  ScanLine,
  Crop,
  RotateCcw,
  Plus,
  Leaf,
  LoaderCircle,
  Maximize,
  Mic,
  MicOff,
  Settings,
  ShieldCheck,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { request } from './api';
import {
  appendTranscript,
  ConversationMessage,
  Generation,
  LatestQueue,
} from './core';
import {
  captureBest,
  captureMeta,
  CameraSettings,
  defaultCameraSettings,
  defaultCorners,
  focusCameraSettings,
  homography,
  isFullFrameCorners,
  Point,
  renderFrame,
  Rotation,
} from './camera';
import { loadCameraSettings, preferredCameraDevice, rememberCameraDevice, saveCameraSettings } from './camera-settings';
import CurriculumPanel from './CurriculumPanel';
import LearningMemory from './LearningMemory';
import PracticePanel from './PracticePanel';
import { BasicConnection } from './session';

type NativeFrame = { image: string; meta: Record<string, unknown> };
type Student = {
  id: string;
  name: string;
  grade: number;
  preferences: string;
  school_id: string | null;
  school_name: string | null;
};
type School = {
  school: string;
  year: number | null;
  source: string;
  notice: string;
  textbooks: Record<string, Record<string, string>>;
  events: { date: string; end?: string; name: string }[];
};
type VoiceOption = { id: string; label: string };
type Finalization = {
  progress?: { completed:number; total:number; stage:string; cached:boolean } | null;
  session_id: string;
  state: string;
  stage: string;
  snapshot_saved: boolean;
  summary_available: boolean;
  online: boolean;
  error?: string | null;
};
function requestFinalization(id: string, action: 'finalize' | 'finalization' | 'finalization/retry', body?: unknown) {
  return request<Finalization>(`/sessions/${id}/${action}`, body, undefined, AbortSignal.timeout(45000));
}

type Boot = {
  students: Student[];
  schools: Record<string, School>;
  teacher_defaults: Record<string, { teacher_name: string }>;
  codex_voice_options?: VoiceOption[];
  capabilities: Record<
    string,
    { ready: boolean; reason?: string }
  >;
};
const modes = [
  ['codex', 'Codex Live', '使用 ChatGPT 訂閱'],
  ['agy', 'agy Live', '使用 Google 訂閱'],
] as const;
// Leave time for the server to recognize a photo before sending another background capture.
const BACKGROUND_CAPTURE_INTERVAL_MS = 18000;
const BACKGROUND_CAPTURE_INTERVAL_SECONDS = BACKGROUND_CAPTURE_INTERVAL_MS / 1000;
function gradeLabel(grade: number) {
  if (grade <= 6) return `國小 ${grade} 年級`;
  if (grade <= 9) return `國中 ${grade - 6} 年級`;
  return `高中 ${grade - 9} 年級`;
}
function drawFrame(target: HTMLCanvasElement | null, frame: HTMLCanvasElement) {
  if (!target) return;
  if (target.width !== frame.width) target.width = frame.width;
  if (target.height !== frame.height) target.height = frame.height;
  target.getContext('2d')?.drawImage(frame, 0, 0);
}
const preview: Boot = {
  students: [], schools: {}, teacher_defaults: {},
  capabilities: {},
};
const emptyStudent: Student = {
  id: '', name: '', grade: 3, preferences: '', school_id: null, school_name: null,
};

export default function App() {
  const [boot, setBoot] = useState<Boot>(preview),
    [selected, setSelected] = useState(''),
    [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const notes = noteDrafts[selected] ?? '';
  const [lessonNotes, setLessonNotes] = useState('');
  const resumedLesson = useRef(false);
  const [teacherName, setTeacherName] = useState('');
  const [saved, setSaved] = useState(false);
  const [resumable, setResumable] = useState<{id:string; mode:string} | null>(null);
  const [basicVoice, setBasicVoice] = useState<'codex' | 'agy'>('codex');
  const [codexVoice, setCodexVoice] = useState('');
  const [nativeVoiceStatus, setNativeVoiceStatus] = useState('off');
  const modeReady = !!boot.capabilities[basicVoice]?.ready;
  const [agyProposal, setAgyProposal] = useState<{ id: string; lines: string[]; tool: string } | null>(null);
  const [sid, setSid] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [parent, setParent] = useState(false),
    [tab, setTab] = useState('profile');
  const [profileDraft, setProfileDraft] = useState<Student | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [newStudentName, setNewStudentName] = useState('');
  const [newStudentGrade, setNewStudentGrade] = useState(3);
  const [showStudentForm, setShowStudentForm] = useState(false);
  const parentTrigger = useRef<HTMLButtonElement>(null);
  const parentDialog = useRef<HTMLElement>(null);
  const [cameraPreviewExpanded, setCameraPreviewExpanded] = useState(false);
  const [full, setFull] = useState(false),
    [cameraOn, setCameraOn] = useState(false),
    [cameraReady, setCameraReady] = useState(false),
    [micOn, setMicOn] = useState(false),
    [speaking, setSpeaking] = useState(false),
    [captured, setCaptured] = useState(0);
  const [photoStatus, setPhotoStatus] = useState('等待拍照');
  const [cameraSettings, setCameraSettings] = useState<CameraSettings>(defaultCameraSettings);
  const cameraSettingsRef = useRef(cameraSettings);
  cameraSettingsRef.current = cameraSettings;
  const [focusRect, setFocusRect] = useState<[number,number,number,number] | null>(null);
  const [focusPicking, setFocusPicking] = useState(false);
  const focusStart = useRef<Point | null>(null);
  const selectionBox = useRef<HTMLDivElement>(null);
  const activeCameraSettings = useMemo(
    () => (focusRect ? focusCameraSettings(cameraSettings, focusRect) : cameraSettings),
    [cameraSettings, focusRect],
  );
  const activeSettingsRef = useRef(activeCameraSettings);
  activeSettingsRef.current = activeCameraSettings;
  const [cameraDeviceId, setCameraDeviceId] = useState(preferredCameraDevice);
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [cameraSize, setCameraSize] = useState({ width: 0, height: 0 });
  const [cameraWanted, setCameraWanted] = useState(true);
  const [cameraLoading, setCameraLoading] = useState(false);
  const cameraWantedRef = useRef(true);
  const [cameraEditing, setCameraEditing] = useState(false);
  const [draftCorners, setDraftCorners] = useState<Point[]>(defaultCorners);
  const [takingPhoto, setTakingPhoto] = useState(false);
  const [cameraMessage, setCameraMessage] = useState('正在開啟鏡頭預覽…');
  const [previewRatio, setPreviewRatio] = useState(16 / 9);
  const [micLevel, setMicLevel] = useState(0);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [micDeviceId, setMicDeviceId] = useState('');
  const [micChecking, setMicChecking] = useState(false);
  const [history, setHistory] = useState<any>(null),
    [elapsed, setElapsed] = useState(0);
  const video = useRef<HTMLVideoElement>(null),
    homeCanvas = useRef<HTMLCanvasElement>(null),
    lessonCanvas = useRef<HTMLCanvasElement>(null),
    correctedCanvas = useRef<HTMLCanvasElement>(null),
    cam = useRef<MediaStream | null>(null),
    mic = useRef<MediaStream | null>(null);
  const micEnabled = useRef(false),
    epoch = useRef(new Generation()),
    sidRef = useRef(''),
    selectedRef = useRef(selected),
    historyRequest = useRef(0),
    boardRef = useRef<HTMLDivElement>(null);
  selectedRef.current = selected;
  const cameraRequest = useRef(0);
  const cameraPromise = useRef<Promise<void> | null>(null);
  const cameraDrain = useRef<Promise<void> | null>(null);
  const nativePhotoTask = useRef<Promise<NativeFrame | null> | null>(null);
  const nativePhotoSettings = useRef<CameraSettings | null>(null);
  const dragCorner = useRef<number | null>(null);
  const micMeter = useRef<{ stream: MediaStream; context: AudioContext; timer: number } | null>(
    null,
  );
  const micCheckRequest = useRef(0);
  const micCheckPending = useRef(false);
  const micRequest = useRef(0);
  const micPending = useRef(false);
  const startRequest = useRef(0);
  const startPending = useRef(false);
  const teaching = useRef<BasicConnection | null>(null);
  const recoverDevices = useRef({ camera: false, mic: false });
  const [online, setOnline] = useState(false);
  const [finalization, setFinalization] = useState<Finalization | null>(null);
  const [finalizationWaitSeconds, setFinalizationWaitSeconds] = useState(0);
  const [startupChecked, setStartupChecked] = useState(false);
  const [startupError, setStartupError] = useState(false);
  const photoCounts = useRef({ captured: 0, submitted_to_runtime: 0 });
  const finalizationRequest = useRef<typeof photoCounts.current | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [lesson, setLesson] = useState<{
    tasks: { id: string; title: string; status: string }[];
    confirmed: boolean;
    all_done: boolean;
  }>({ tasks: [], confirmed: false, all_done: false });
  const [typed, setTyped] = useState('');
  const [interactionMode,setInteractionMode] = useState<'normal' | 'listening' | 'closing'>('normal');
  const [inputSpeaker,setInputSpeaker] = useState('unknown');
  const messagesEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [messages]);
  const student = boot.students.find((s) => s.id === selected) ?? boot.students[0] ?? emptyStudent;
  const draft = profileDraft?.id === selected ? profileDraft : student;
  const profileDirty = !!draft && !!student && (
    draft.name !== student.name || draft.grade !== student.grade ||
    (draft.school_name ?? '') !== (student.school_name ?? '') || draft.preferences !== student.preferences
  );
  const school = student.school_id ? boot.schools[student.school_id] : undefined;
  const activeTeacherName =
    teacherName || boot.teacher_defaults?.[selected]?.teacher_name || '老師';
  const report = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const trace = (event: string, detail?: string | number) => {
    void window.desktop?.diagnostic(event, detail).catch(() => {});
    if (selectedRef.current === 'student-test' && sidRef.current)
      void request(`/sessions/${sidRef.current}/events`, {
        kind: 'client_diagnostic', payload: { event, detail: String(detail ?? '') },
      }).catch(() => {});
  };
  const refresh = () => request<Boot>('/bootstrap').then((value) => {
    setBoot(value);
    setSelected(current => value.students.some(s => s.id === current) ? current : value.students[0]?.id ?? '');
    return value;
  });
  useEffect(() => {
    setHistory(null);
    setSaved(false);
    const defaults = boot.teacher_defaults?.[selected];
    setTeacherName(defaults?.teacher_name ?? '');
  }, [
    selected,
    boot.teacher_defaults?.[selected]?.teacher_name,
  ]);
  useEffect(() => {
    let current = true;
    setResumable(null);
    if (selected && !sid && window.desktop)
      void request<{id:string; mode:string} | null>(`/students/${selected}/resumable-session`)
        .then(value => { if (current) setResumable(value); }).catch(report);
    return () => { current = false; };
  }, [selected, sid]);
  useEffect(() => {
    try { setBasicVoice(window.localStorage.getItem(`basic-voice:${selected}`) === 'agy' ? 'agy' : 'codex'); }
    catch { setBasicVoice('codex'); }
    try { setCodexVoice(window.localStorage.getItem(`codex-voice:${selected}`) ?? ''); }
    catch { setCodexVoice(''); }
  }, [selected]);
  useEffect(() => {
    if (parent) parentDialog.current?.querySelector('.modal-content')?.scrollTo(0, 0);
  }, [parent, tab, selected]);
  function chooseCodexVoice(value:string, live=false) {
    setCodexVoice(value);
    try { window.localStorage.setItem(`codex-voice:${selected}`,value); } catch { /* Optional preference. */ }
    if (live) teaching.current?.selectNativeVoice(value);
  }
  function chooseBasicVoice(value: 'codex' | 'agy') {
    setBasicVoice(value);
    try { window.localStorage.setItem('basic-voice:' + selected, value); } catch { /* Optional preference. */ }
  }
  async function openAgySetup() {
    if (!window.desktop) return;
    setBusy(true);
    setError('');
    try {
      await window.desktop.setupAgy();
      await refresh();
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (!window.desktop) { setStartupChecked(true); return; }
    Promise.all([refresh(), request<{items: Finalization[]}>('/finalizations/pending')])
      .then(async ([, {items}]) => {
        if (items.length) {
          setFinalization(items[0]);
          await window.desktop?.setFinalizing(true);
        }
      })
      .catch((error) => { report(error); setStartupError(true); })
      .finally(() => setStartupChecked(true));
  }, []);
  useEffect(() => {
    if (!finalization) return;
    const id = finalization.session_id;
    // The initial POST creates the job. Polling before it returns can read a 404
    // or, during a retry, the failure from the previous attempt.
    if (finalization.state === 'submitting' || finalization.state === 'failed') return;
    if (finalization.state === 'completed') {
      const timer = window.setTimeout(() => {
        void request<{items: Finalization[]}>('/finalizations/pending')
          .then(async ({items}) => {
            if (items.length) setFinalization(items[0]);
            else {
              await window.desktop?.setFinalizing(false);
              setFinalization(null);
            }
          })
          .catch(async (err) => {
            report(err);
            await window.desktop?.setFinalizing(false).catch(() => {});
            setFinalization(null);
          });
      }, 800);
      return () => window.clearTimeout(timer);
    }
    let disposed = false;
    let failures = 0;
    const poll = async () => {
      try {
        const value = await requestFinalization(id, 'finalization');
        if (disposed) return;
        failures = 0;
        setFinalization((current) => current?.session_id === id && current.state === finalization.state ? value : current);
      } catch {
        if (disposed) return;
        if (++failures >= 3) {
          setFinalization((current) => current?.session_id === id && current.state === finalization.state
            ? { ...current, state: 'failed', error: '無法確認整理進度，請重新檢查。' } : current);
          return;
        }
      }
      timer = window.setTimeout(poll, 1600);
    };
    let timer = window.setTimeout(poll, 1600);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [finalization?.session_id, finalization?.state]);
  useEffect(() => {
    if (!parent) return;
    setProfileDraft({ ...student });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const frame = requestAnimationFrame(() => parentDialog.current?.querySelector<HTMLElement>('button')?.focus());
    return () => {
      cancelAnimationFrame(frame);
      document.body.style.overflow = previousOverflow;
    };
  }, [parent]);
  useEffect(() => {
    if (!parent) return;
    setProfileDraft({ ...student });
    setSaved(false);
  }, [selected]);
  useEffect(() => {
    if (!finalization) {
      setFinalizationWaitSeconds(0);
      return;
    }
    const started = Date.now();
    setFinalizationWaitSeconds(0);
    const timer = window.setInterval(() => setFinalizationWaitSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [finalization?.session_id]);
  useEffect(() => {
    if (!parent || tab !== 'history' || !window.desktop) {
      historyRequest.current++;
      return;
    }
    const requestId = ++historyRequest.current;
    const studentId = selected;
    setHistory(null);
    request(`/students/${studentId}/history`)
      .then((value) => {
        if (requestId === historyRequest.current && selectedRef.current === studentId)
          setHistory(value);
      })
      .catch((error) => {
        if (requestId === historyRequest.current) report(error);
      });
    return () => {
      historyRequest.current++;
    };
  }, [parent, tab, selected]);
  async function reloadHistory(studentId: string) {
    const requestId = ++historyRequest.current;
    const value = await request(`/students/${studentId}/history`);
    if (requestId === historyRequest.current && selectedRef.current === studentId)
      setHistory(value);
  }
  function chime() {
    try {
      const ctx = new AudioContext();
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.8);
      gain.connect(ctx.destination);
      const o = ctx.createOscillator();
      o.frequency.value = 660;
      o.connect(gain);
      o.start();
      o.stop(ctx.currentTime + 0.8);
      o.onended = () => void ctx.close();
    } catch {}
  }
  useEffect(
    () =>
      window.desktop?.onFocus((value) => {
        setFull(value);
        if (!value) {
          chime();
          if (sidRef.current)
            void request(`/sessions/${sidRef.current}/events`, {
              kind: 'focus_exit',
              payload: { at: new Date().toISOString() },
            }).catch(report);
        }
      }),
    [],
  );
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (parent) {
        if (e.key === 'Escape') {
          e.preventDefault();
          void closeParent();
        } else if (e.key === 'Tab') {
          const dialog = parentDialog.current;
          if (!dialog) return;
          const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href]',
          )).filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
          if (!focusable.length) return;
          const first = focusable[0], last = focusable[focusable.length - 1];
          if (!dialog.contains(document.activeElement) || (e.shiftKey && document.activeElement === first)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (e.key === 'Escape' && focusPicking) {
        e.preventDefault();
        cancelSelection();
        return;
      }
      if (e.key === 'Escape' || e.key === 'F11') {
        e.preventDefault();
        void window.desktop?.focus(e.key === 'Escape' ? false : !full);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [full, parent, profileDirty, profileSaving, tab, focusPicking]);
  useEffect(
    () =>
      window.desktop?.onSuspend((reason) => {
        trace('media_suspend', reason);
        epoch.current.next();
        startRequest.current++;
        startPending.current = false;
        cameraWantedRef.current = false;
        setCameraWanted(false);
        stopDevices();
        setCameraMessage('裝置已停止，請手動重新開啟鏡頭');
        setSpeaking(false);


        const interruptedTeaching = teaching.current;
        teaching.current = null;
        setOnline(false);
        setReconnecting(false);
        setBusy(false);
        void interruptedTeaching?.close().catch(report);

        if (reason === 'core') {
          sidRef.current = '';
          setSid('');
          setAgyProposal(null);
          setThinking(false);
          setNativeVoiceStatus('off');
          setFocusRect(null);
          setFocusPicking(false);
          setInteractionMode('normal');
          setInputSpeaker('unknown');
          void window.desktop?.closeBoard().catch(() => {});
          setError('本機核心已中斷，裝置已停止。請重新啟動伴讀；本次紀錄會標記為中斷。');
        } else {
          setError('裝置已因鎖定或休眠而停止。若原本正在 AI 陪讀，請結束本次後重新開始。');
        }
      }),
    [],
  );
  useEffect(() => {
    const target = boardRef.current;
    if (!sid || !target) return;
    const observer = new ResizeObserver(() => {
      const r = target.getBoundingClientRect();
      void window.desktop
        ?.resizeBoard({
          x: r.x + 1,
          y: r.y + 1,
          width: Math.max(0, r.width - 2),
          height: Math.max(0, r.height - 2),
        })
        .catch(report);
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [sid]);
  useEffect(() => {
    if (!sid) return;
    const start = Date.now();
    setElapsed(0);
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(id);
  }, [sid]);
  useEffect(() => {
    if (!sid || !cameraOn || focusPicking) return;
    const generation = epoch.current.current();
    let disposed = false;
    const current = () => !disposed && epoch.current.accepts(generation);
    const queue = new LatestQueue<CameraSettings>(async (settings) => {
      if (!current()) return;
      const frame = await takeNativePhoto(settings);
      if (!frame || !current()) return;
      await teaching.current?.frame(frame.image, frame.meta);
    }, (error) => { if (current()) report(error); });
    const snap = () => queue.push(activeSettingsRef.current);
    const initial = setTimeout(snap, focusRect ? 0 : 1200);
    const timer = setInterval(snap, BACKGROUND_CAPTURE_INTERVAL_MS);
    return () => {
      disposed = true;
      clearTimeout(initial);
      clearInterval(timer);
      queue.close();
    };
  }, [sid, cameraOn, focusRect, focusPicking, online]);
  useEffect(() => {
    if (!cameraOn || parent || (sid && !cameraPreviewExpanded && cameraReady)) return;
    let frameId = 0;
    let lastDraw = 0;
    const draw = (time: number) => {
      if (!document.hidden && time - lastDraw >= 80 && video.current?.readyState && video.current.readyState >= 2) {
        lastDraw = time;
        try {
          const active =
            cameraEditing && !sid ? { ...cameraSettings, corners: draftCorners }
              : sid && !focusPicking ? activeCameraSettings : cameraSettings;
          const frame = renderFrame(video.current, active, sid ? 340 : 720, cameraEditing && !sid);
          drawFrame(sid ? lessonCanvas.current : homeCanvas.current, frame);
          setCameraReady(true);
          if (!sid) {
            // The second render reuses the preview canvas. Read its original dimensions first.
            const ratio = frame.width / frame.height;
            setPreviewRatio((old) => (Math.abs(old - ratio) > 0.005 ? ratio : old));
            if (cameraEditing) drawFrame(correctedCanvas.current, renderFrame(video.current, active, 320));
          }
        } catch (e) {
          if (!cameraEditing) report(e);
          const target = correctedCanvas.current;
          if (target) target.getContext('2d')?.clearRect(0, 0, target.width, target.height);
        }
      }
      frameId = window.requestAnimationFrame(draw);
    };
    frameId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frameId);
  }, [cameraOn, cameraSettings, cameraEditing, draftCorners, sid, focusRect, focusPicking, parent, cameraPreviewExpanded, cameraReady]);
  useEffect(() => {
    if (!window.desktop) {
      setCameraMessage('桌面程式中可預覽鏡頭');
      return;
    }
    const refreshDevices = () => {
      void listDevices();
    };
    navigator.mediaDevices?.addEventListener('devicechange', refreshDevices);
    return () => {
      navigator.mediaDevices?.removeEventListener('devicechange', refreshDevices);
      releaseCamera();
      stopMicCheck();
    };
  }, []);
  useEffect(() => {
    if (window.desktop && startupChecked && !startupError && !finalization && !sid && cameraWantedRef.current)
      void ensureCamera();
  }, [startupChecked, finalization?.session_id, sid]);
  useEffect(
    () => () => {
      cam.current?.getTracks().forEach((t) => t.stop());
      mic.current?.getTracks().forEach((t) => t.stop());
    },
    [],
  );
  function stopDevices() {
    micRequest.current++;
    micPending.current = false;

    try { teaching.current?.setMic(false); } catch (e) { report(e); }
    releaseCamera();
    stopMicCheck();
    mic.current?.getTracks().forEach((t) => t.stop());
    mic.current = null;
    setMicOn(false);
    micEnabled.current = false;

  }
  async function listDevices() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      setCameraDevices(all.filter((d) => d.kind === 'videoinput'));
      setMicDevices(all.filter((d) => d.kind === 'audioinput'));
    } catch {
      /* device list is optional */
    }
  }
  function releaseCamera() {
    cameraRequest.current++;
    if (cameraPromise.current || nativePhotoTask.current) {
      cameraDrain.current = Promise.allSettled([cameraPromise.current, nativePhotoTask.current]).then(() => {});
      void window.desktop?.cancelPhoto().catch(report);
    }
    cameraPromise.current = null;
    setCameraLoading(false);
    try { teaching.current?.setCamera(false); } catch (e) { report(e); }
    cam.current?.getTracks().forEach((t) => t.stop());
    cam.current = null;
    if (video.current) video.current.srcObject = null;
    setCameraOn(false);
    setPhotoStatus('等待拍照');
    setCameraReady(false);
    setCameraEditing(false);
    setFocusPicking(false);
    setFocusRect(null);
    focusStart.current = null;
  }
  async function ensureCamera(deviceId = cameraDeviceId) {
    if (cameraDrain.current) {
      const drain = cameraDrain.current;
      const requestId = cameraRequest.current;
      await drain;
      if (cameraDrain.current === drain) cameraDrain.current = null;
      if (requestId !== cameraRequest.current || !cameraWantedRef.current) return;
    }
    if (nativePhotoTask.current) { await nativePhotoTask.current; return; }
    if (cam.current?.getVideoTracks().some((t) => t.readyState === 'live')) return;
    if (cameraPromise.current) return cameraPromise.current;
    const requestId = ++cameraRequest.current;
    setCameraLoading(true);
    setCameraMessage('正在開啟鏡頭預覽…');
    const pending = (async () => {
      try {
        const requestCamera = (id: string) =>
          navigator.mediaDevices.getUserMedia({
            video: {
              ...(id ? { deviceId: { exact: id } } : {}),
              width: { ideal: 1920 },
              height: { ideal: 1080 },
            },
            audio: false,
          });
        let stream: MediaStream;
        let usedFallback = false;
        try {
          stream = await requestCamera(deviceId);
        } catch (error) {
          if (
            !deviceId ||
            !['NotFoundError', 'OverconstrainedError'].includes((error as DOMException).name)
          )
            throw error;
          stream = await requestCamera('');
          usedFallback = true;
        }
        if (requestId !== cameraRequest.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cam.current = stream;
        const track = stream.getVideoTracks()[0];
        const actual = track.getSettings();
        const id = actual.deviceId ?? deviceId;
        const width = actual.width ?? 1920,
          height = actual.height ?? 1080;
        setCameraDeviceId(id);
        if (id) rememberCameraDevice(id);
        setCameraSize({ width, height });
        setCameraSettings(loadCameraSettings(id, width, height));
        setCameraEditing(false);
        setCameraReady(false);
        setCameraOn(true);
        setCameraMessage(
          usedFallback ? '原相機未連接，已改用預設相機；畫面只在本機預覽' : '鏡頭預覽只在本機處理',
        );
        teaching.current?.setCamera(true);
        if (video.current) {
          video.current.srcObject = stream;
          void video.current.play().catch(() => {});
        }
        track.onended = () => {
          if (cam.current === stream) {
            releaseCamera();
            setCameraMessage('鏡頭已中斷，請重新開啟或選擇其他鏡頭');
          }
        };
        void listDevices();
      } catch (e) {
        if (requestId === cameraRequest.current) {
          setCameraMessage('無法開啟鏡頭；請檢查連接與權限');
          report(e);
          void listDevices();
        }
        trace('camera_error', e instanceof Error ? e.name : 'unknown');
      }
    })();
    cameraPromise.current = pending;
    try {
      await pending;
    } finally {
      if (cameraPromise.current === pending) {
        cameraPromise.current = null;
        setCameraLoading(false);
      }
    }
  }
  async function takeNativePhoto(settings: CameraSettings): Promise<NativeFrame | null> {
    // A changed selection must wait for the previous exposure to release the
    // camera. Never label its old pixels as the newly selected question.
    const generation = epoch.current.current();
    const requestId = cameraRequest.current;
    if (nativePhotoTask.current) {
      if (nativePhotoSettings.current === settings) return nativePhotoTask.current;
      await nativePhotoTask.current.catch(() => {});
      if (settings !== activeSettingsRef.current || !epoch.current.accepts(generation) ||
          requestId !== cameraRequest.current) return null;
      return takeNativePhoto(settings);
    }
    const stream = cam.current;
    const track = stream?.getVideoTracks()[0];
    if (!track || !window.desktop || !cameraWantedRef.current) return null;
    const device = track.getSettings();
    const previewWidth = device.width ?? video.current?.videoWidth ?? 1920;
    const previewHeight = device.height ?? video.current?.videoHeight ?? 1080;
    const accepts = () => requestId === cameraRequest.current && cameraWantedRef.current &&
      epoch.current.accepts(generation);
    // MediaCapture needs exclusive access on devices such as Link 2C. Keep the
    // logical camera and audio connection active while releasing only preview tracks.
    stream!.getTracks().forEach((item) => item.stop());
    cam.current = null;
    if (video.current) video.current.srcObject = null;
    setTakingPhoto(true);
    const pending = (async () => {
      let succeeded = false;
      try {
        const photo = await window.desktop!.takePhoto({ label: track.label,
          aspectRatio: previewWidth / previewHeight });
        if (!accepts()) return null;
        const image = new Image();
        image.src = photo.image;
        await image.decode();
        if (!accepts()) return null;
        if (image.naturalWidth !== photo.width || image.naturalHeight !== photo.height)
          throw Error('原生照片解析度資訊不一致');
        const encoded = captureBest(image, settings);
        const capturedFrame = { image: encoded, meta: {
          ...captureMeta(image, settings), capture_method: photo.method,
          captured_at: photo.captured_at,
        } };
        succeeded = true;
        return capturedFrame;
      } catch (error) {
        if (accepts()) throw error;
        return null;
      } finally {
        if (accepts()) {
          try {
            const restored = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
              ...(device.deviceId ? { deviceId: { exact: device.deviceId } } : {}),
              width: { ideal: previewWidth }, height: { ideal: previewHeight },
            } });
            if (!accepts()) restored.getTracks().forEach((item) => item.stop());
            else {
              cam.current = restored;
              if (video.current) {
                video.current.srcObject = restored;
                void video.current.play().catch(() => {});
              }
              restored.getVideoTracks()[0].onended = () => {
                if (cam.current === restored) {
                  releaseCamera();
                  setCameraMessage('鏡頭已中斷，請重新開啟或選擇其他鏡頭');
                }
              };
              setCameraMessage(succeeded ? '原生拍照完成；預覽已恢復' : '拍照未完成；預覽已恢復');
            }
          } catch (error) {
            if (accepts()) {
              releaseCamera();
              setCameraMessage('照片拍攝後無法恢復預覽，請重新開啟鏡頭');
              report(error);
            }
          }
        }
      }
    })();
    // Camera-off or lesson-end may occur while preview restoration is awaiting
    // device access. Discard the photo after that await as well.
    const guarded = pending.then((frame) => {
      if (!frame || !accepts() || settings !== activeSettingsRef.current) return null;
      photoCounts.current.captured++;
      setCaptured(photoCounts.current.captured);
      return frame;
    }, (error) => {
      if (accepts()) throw error;
      return null;
    });
    nativePhotoSettings.current = settings;
    nativePhotoTask.current = guarded;
    try { return await guarded; }
    finally {
      if (nativePhotoTask.current === guarded) {
        nativePhotoTask.current = null;
        nativePhotoSettings.current = null;
        setTakingPhoto(false);
      }
    }
  }
  async function switchCamera(deviceId: string) {
    setFocusRect(null);
    setFocusPicking(false);
    releaseCamera();
    cameraWantedRef.current = true;
    setCameraWanted(true);
    setCameraDeviceId(deviceId);
    rememberCameraDevice(deviceId);
    await ensureCamera(deviceId);
  }
  async function cameraToggle() {
    if (cam.current || cameraPromise.current || nativePhotoTask.current) {
      cameraWantedRef.current = false;
      setCameraWanted(false);
      releaseCamera();
      setCameraMessage('鏡頭已關閉');
    } else {
      cameraWantedRef.current = true;
      setCameraWanted(true);
      await ensureCamera();
    }
  }
  function updateCameraSettings(changes: Partial<CameraSettings>) {
    const next = { ...cameraSettingsRef.current, ...changes };
    cameraSettingsRef.current = next;
    setCameraSettings(next);
    if (cameraSize.width && cameraSize.height) {
      try { saveCameraSettings(cameraDeviceId, cameraSize.width, cameraSize.height, next); }
      catch { setError('已套用相機設定，但無法儲存。下次啟動時請重新確認。'); }
    }
  }
  function stopMicCheck() {
    micCheckRequest.current++;
    micCheckPending.current = false;
    const meter = micMeter.current;
    setMicChecking(false);
    if (!meter) return;
    window.clearInterval(meter.timer);
    meter.stream.getTracks().forEach((t) => t.stop());
    void meter.context.close().catch(() => {});
    micMeter.current = null;
    setMicLevel(0);
  }
  async function toggleMicCheck() {
    if (micMeter.current || micCheckPending.current) {
      stopMicCheck();
      return;
    }
    const requestId = ++micCheckRequest.current;
    micCheckPending.current = true;
    setMicChecking(true);
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: micDeviceId ? { deviceId: { exact: micDeviceId } } : true,
        video: false,
      });
      if (requestId !== micCheckRequest.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      const timer = window.setInterval(() => {
        analyser.getByteTimeDomainData(samples);
        const rms = Math.sqrt(
          samples.reduce((sum, x) => sum + ((x - 128) / 128) ** 2, 0) / samples.length,
        );
        setMicLevel(Math.min(100, Math.round(rms * 500)));
      }, 120);
      micMeter.current = { stream, context, timer };
      stream.getAudioTracks()[0].onended = () => {
        if (micMeter.current?.stream === stream) {
          stopMicCheck();
          setError('麥克風已中斷，請重新選擇或連接裝置。');
        }
      };
      micCheckPending.current = false;
      void listDevices();
    } catch (e) {
      void context?.close().catch(() => {});
      stream?.getTracks().forEach((t) => t.stop());
      if (requestId === micCheckRequest.current) {
        micCheckPending.current = false;
        setMicChecking(false);
        report(e);
      }
    }
  }
  async function enableMic() {
    if (micPending.current) return;
    micPending.current = true;
    const requestId = ++micRequest.current;
    const ticket = epoch.current.current();
    try {
      const stream =
        mic.current ??
        (await navigator.mediaDevices.getUserMedia({
          audio: {
            ...(micDeviceId ? { deviceId: { exact: micDeviceId } } : {}),
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        }));
      if (!epoch.current.accepts(ticket) || requestId !== micRequest.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      mic.current = stream;
      stream.getTracks().forEach((t) => {
        t.enabled = true;
        t.onended = () => {
          if (mic.current === stream) {
            mic.current = null;
            micEnabled.current = false;
            setMicOn(false);
            teaching.current?.setMic(false);
            setError('麥克風已中斷，請重新連接或開啟麥克風。');
          }
        };
      });
      micEnabled.current = true;
      const client = teaching.current;
      if (client) {
        await client.attachMicrophone(stream);
        if (
          !epoch.current.accepts(ticket) ||
          requestId !== micRequest.current ||
          client !== teaching.current
        ) {
          client.setMic(false);
          return;
        }
        client.setMic(true);
      }
      setMicOn(true);
    } catch (e) {
      if (epoch.current.accepts(ticket) && requestId === micRequest.current) {
        trace('microphone_error', e instanceof Error ? e.name : 'unknown');
        mic.current?.getTracks().forEach((t) => t.stop());
        mic.current = null;
        micEnabled.current = false;
        setMicOn(false);
        teaching.current?.setMic(false);
        report(e);
      }
    } finally {
      if (requestId === micRequest.current) micPending.current = false;
    }
  }
  async function toggleMic() {
    if (micEnabled.current && micOn) {
      micRequest.current++;
      micPending.current = false;
      micEnabled.current = false;
      mic.current?.getAudioTracks().forEach((track) => { track.enabled = false; });
      setMicOn(false);
      teaching.current?.setMic(false);
    } else if (mic.current?.getAudioTracks().some((track) => track.readyState === 'live')) {
      micEnabled.current = true;
      mic.current.getAudioTracks().forEach((track) => { track.enabled = true; });
      teaching.current?.setMic(true);
      setMicOn(true);
    } else await enableMic();
  }
  async function start(resumeId?: string) {
    if (startPending.current || profileSaving || !selected) return;
    startPending.current = true;
    const requestId = ++startRequest.current;
    let createdId = '';
    setError('');
    setBusy(true);
    try {
      setSpeaking(false);
      stopMicCheck();
      setCameraEditing(false);
      await teaching.current?.close();
      teaching.current = null;
      if (!window.desktop)
        throw Error('介面預覽無法開始陪讀。請使用 npm start 開啟 Windows 桌面程式。');
      const state = await request('/sessions', {
        student_id: selected, notes, teacher_name: teacherName, basic_voice: basicVoice,
        codex_voice: basicVoice === 'codex' ? codexVoice : '',
        ...(resumeId ? { resume_session_id: resumeId } : {}),
      });
      createdId = state.id;
      if (requestId !== startRequest.current) {
        await request(`/sessions/${createdId}/end`, {}).catch(() => {});
        return;
      }
      epoch.current.next();
      sidRef.current = state.id;
      setBasicVoice(state.basic_voice === 'agy' ? 'agy' : 'codex');
      if (state.basic_voice === 'codex') chooseCodexVoice(state.codex_voice ?? '');
      setNativeVoiceStatus('off');
      setTeacherName(state.teacher_name);
      resumedLesson.current = !!resumeId;
      setLessonNotes(state.notes ?? notes);
      setCameraPreviewExpanded(false);
      setCameraReady(false);
      setAgyProposal(null);
      setThinking(false);
      setInteractionMode('normal');
      setInputSpeaker('unknown');
      setSid(state.id);
      trace('session_start', state.basic_voice);
      photoCounts.current = { captured: 0, submitted_to_runtime: 0 };
      setCaptured(0);
      setPhotoStatus('等待拍照');
      setMessages([]);
      setFocusRect(null);
      setFocusPicking(false);
      setLesson(state.lesson ?? { tasks: [], confirmed: false, all_done: false });
      setTyped('');
      setOnline(false);
      setReconnecting(false);
      await window.desktop.focus(true);
      if (cameraWantedRef.current) await ensureCamera();
      if (requestId !== startRequest.current || sidRef.current !== state.id) return;
      if (state.online) {
        const connection = await window.desktop.connection();
        if (!connection) throw Error('本機核心連線已中斷');
        if (requestId !== startRequest.current || sidRef.current !== state.id) return;
        teaching.current = createTeaching(state.id, state.teacher_name);
        await teaching.current.connect(connection.base, connection.token);
        if (requestId !== startRequest.current || sidRef.current !== state.id) return;
        teaching.current.setCamera(Boolean(cameraWantedRef.current && (cam.current || nativePhotoTask.current)));
        setOnline(true);
        await enableMic();
        if (requestId !== startRequest.current || sidRef.current !== state.id) return;
        teaching.current?.begin();
      } else micEnabled.current = false;
    } catch (e) {
      if (requestId !== startRequest.current) return;
      report(e);
      if (createdId && sidRef.current === createdId) {
        cameraWantedRef.current = false;
        setCameraWanted(false);
        stopDevices();
        setCameraMessage('裝置已停止，請手動重新開啟鏡頭');
        await teaching.current?.close().catch(() => {});
        teaching.current = null;
        await request(`/sessions/${createdId}/end`, {}).catch(() => {});
        sidRef.current = '';
        setSid('');
        setOnline(false);
        await window.desktop?.focus(false).catch(() => {});
      }
    } finally {
      if (requestId === startRequest.current) {
        startPending.current = false;
        setBusy(false);
      }
    }
  }
  async function end() {
    const id = sidRef.current;
    if (!id) return;
    trace('session_end');
    setLessonNotes('');
    if (!resumedLesson.current) setNoteDrafts((drafts) => ({ ...drafts, [selected]: '' }));
    setBusy(true);
    setFinalization({session_id:id,state:'submitting',stage:'stopping',snapshot_saved:false,
      summary_available:false,online});
    void window.desktop?.setFinalizing(true);
    startRequest.current++;
    startPending.current = false;
    epoch.current.next();
    stopDevices();
    setSpeaking(false);
    const endingTeaching = teaching.current;
    try { endingTeaching?.stopPlayback(); } catch (e) { report(e); }
    const finishPayload = { ...photoCounts.current };
    finalizationRequest.current = finishPayload;
    teaching.current = null;
    setOnline(false);
    setReconnecting(false);
    setThinking(false);
    setAgyProposal(null);
    setNativeVoiceStatus('off');
    setInteractionMode('normal');
    setInputSpeaker('unknown');
    sidRef.current = '';
    setSid('');
    setFocusRect(null);
    setFocusPicking(false);
    try {
      try { await window.desktop?.closeBoard(); } catch (e) { report(e); }
      try { await window.desktop?.focus(false); } catch (e) { report(e); }
      setFinalization(await requestFinalization(id, 'finalize', finishPayload));
    } catch (e) {
      report(e);
      setFinalization((current) => current?.session_id === id
        ? {...current,state:'failed',stage:'failed',error:'尚未確認本次紀錄已保存，請重試。'} : current);
    } finally {
      await endingTeaching?.close().catch(report);
      setBusy(false);
    }
  }
  async function retryFinalization() {
    if (!finalization) return;
    const id = finalization.session_id;
    setFinalization({...finalization,state:'submitting',stage:'stopping'});
    try {
      const status = await requestFinalization(id, 'finalization').catch(() => null);
      const result = status
        ? status.state === 'failed'
          ? await requestFinalization(id, 'finalization/retry', {})
          : status
        : await requestFinalization(id, 'finalize', finalizationRequest.current ?? {});
      setFinalization(result);
    } catch (e) {
      report(e);
      setFinalization((current) => current?.session_id === id
        ? {...current,state:'failed',stage:'failed',error:'重新整理失敗，請再試一次。'} : current);
    }
  }
  async function dismissFinalization() {
    if (!finalization) return;
    try {
      await request(`/sessions/${finalization.session_id}/finalization/dismiss`,{});
      const {items} = await request<{items: Finalization[]}>('/finalizations/pending');
      if (items.length) setFinalization(items[0]);
      else {
        await window.desktop?.setFinalizing(false);
        setFinalization(null);
      }
    } catch (e) { report(e); }
  }
  function createTeaching(id: string, teacherLabel: string) {
    return new BasicConnection(
      id,
      {
        event: (event) => {
          if (sidRef.current !== id) return;
          if (event.type === 'photo_observation_ready') setPhotoStatus('已取得辨識結果');
          if (event.type === 'photo_observation_withdrawn') setPhotoStatus('等待新照片');
          if (event.type === 'photo_upload') {
            if (event.stage === 'start') setPhotoStatus('正在傳送照片');
            if (event.stage === 'error') setPhotoStatus('照片傳送失敗');
            if (event.stage === 'done') {
              if (event.accepted) photoCounts.current.submitted_to_runtime++;
              setPhotoStatus(event.accepted ? '等待辨識結果' : '本張未送辨識');
            }
            trace('photo_upload', `${event.stage} chars=${event.image_chars} ms=${event.elapsed_ms ?? 0}`);
          }
          if (event.type === 'transport_backpressure') {
            trace('transport_backpressure', `${event.kind} bytes=${event.buffered_bytes}`);
            micEnabled.current = false;
            mic.current?.getAudioTracks().forEach((track) => { track.enabled = false; });
            setMicOn(false);
            teaching.current?.setMic(false);
          }
          if (event.type === 'thinking') setThinking(true);
          if (event.type === 'native_voice_status') {
            setNativeVoiceStatus(event.stage);
            if (event.stage === 'connected') setError('');
          }
          if (event.type === 'native_voice_speaking') setSpeaking(event.speaking);
          if (event.type === 'agy_classroom_proposal') setAgyProposal(event.id ? {id: event.id, lines: Array.isArray(event.lines) ? event.lines : [], tool: event.tool || ''} : null);
          if (['interrupted', 'transport_lost'].includes(event.type)) setAgyProposal(null);
          if (['speech_started', 'error', 'idle', 'media_stopped', 'interrupted'].includes(event.type))
            setThinking(false);
          if (event.type === 'transcript') {
            setMessages((items) => appendTranscript(items, event, teacherLabel));
          }
          if (event.type === 'lesson') setLesson(event);
          if (event.type === 'interaction_policy') setInteractionMode(event.mode);
          if (event.type === 'ready') {
            setInteractionMode(event.interaction_mode ?? 'normal'); setInputSpeaker(event.input_speaker ?? 'unknown');
            if (event.voice_engine==='codex') chooseCodexVoice(event.codex_voice ?? '');
          }
          if (event.type === 'native_voice_selected') chooseCodexVoice(event.voice);
          if (event.type === 'error') setError(event.message);
          if (event.type === 'transport_lost') {
            trace('socket_lost', event.code);
            recoverDevices.current = { camera: cameraWantedRef.current, mic: micEnabled.current };
            stopDevices();
            setNativeVoiceStatus('off');
            setOnline(false);
            setReconnecting(true);
            setThinking(false);
            setError(`教學連線暫時中斷（代碼 ${event.code}），正在重新連線…`);
          }
          if (event.type === 'transport_restored') {
            trace('socket_restored');
            if (sidRef.current !== id) return;
            setOnline(true);
            setReconnecting(false);
            setError('');
            const devices = recoverDevices.current;
            recoverDevices.current = { camera: false, mic: false };
            void (async () => {
              if (devices.camera) {
                cameraWantedRef.current = true;
                setCameraWanted(true);
                await ensureCamera();
              }
              if (devices.mic && sidRef.current === id) await enableMic();
            })();
          }
          if (event.type === 'transport_retry') trace('socket_retry', event.attempt);
          if (event.type === 'media_stopped') {
            stopDevices();
            setNativeVoiceStatus('off');
            setOnline(false);
            setReconnecting(false);
          }
        },
        error: (message) => {
          if (sidRef.current !== id) return;
          if (message.includes('無法恢復')) trace('socket_recovery_failed');
          setError(message);
          setBusy(false);
        },
        capture: () => takeNativePhoto(activeSettingsRef.current),
        board: async (html, close) => {
          if (close) {
            await window.desktop?.closeBoard();
            return;
          }
          const box = boardRef.current?.getBoundingClientRect();
          if (box)
            await window.desktop?.board(html, {
              x: box.x + 1,
              y: box.y + 1,
              width: Math.max(0, box.width - 2),
              height: Math.max(0, box.height - 2),
            });
        },
      },
    );
  }
  function openParent() {
    epoch.current.next();
    stopMicCheck();
    setSpeaking(false);
    setBusy(false);
    setTab('profile');
    setParent(true);
    setSaved(false);
  }
  async function closeParent() {
    if (profileSaving) return;
    if (tab === 'profile' && profileDirty && !confirm('個人檔案有尚未儲存的修改。要放棄修改並關閉嗎？')) return;
    epoch.current.next();
    setParent(false);
    setProfileDraft(null);
    requestAnimationFrame(() => parentTrigger.current?.focus());
    setSpeaking(false);
    setBusy(false);
  }
  function switchParentStudent(next: Student) {
    if (profileSaving) return;
    if (next.id === selected) return;
    if (tab === 'profile' && profileDirty && !confirm('個人檔案有尚未儲存的修改。要放棄修改並切換學生嗎？')) return;
    setSelected(next.id);
    setProfileDraft({ ...next });
    setHistory(null);
    setSaved(false);
  }
  function switchParentTab(next: string) {
    if (profileSaving) return;
    if (next === tab) return;
    if (tab === 'profile' && profileDirty && !confirm('個人檔案有尚未儲存的修改。要放棄修改並切換頁面嗎？')) return;
    setProfileDraft({ ...student });
    setTab(next);
    setHistory(null);
    setSaved(false);
  }
  async function addStudent() {
    if (!newStudentName.trim() || profileSaving || startPending.current) return;
    setProfileSaving(true);
    try {
      const created = await request<Student>('/students', { name: newStudentName.trim(), grade: newStudentGrade });
      await refresh();
      setSelected(created.id);
      setNewStudentName('');
      setShowStudentForm(false);
    } catch (e) { report(e); }
    finally { setProfileSaving(false); }
  }
  async function loadDemo() {
    setProfileSaving(true);
    try { await request('/demo', {}); await refresh(); }
    catch (e) { report(e); }
    finally { setProfileSaving(false); }
  }
  async function saveProfile() {
    if (!draft || profileSaving) return;
    if (!draft.name.trim()) {
      setError('稱呼不可空白');
      return;
    }
    setProfileSaving(true);
    setSaved(false);
    try {
      await request(`/students/${selected}`, {
        name: draft.name.trim(),
        preferences: draft.preferences,
        grade: draft.grade,
        school_name: draft.school_name ?? '',
      }, 'PUT');
      const updated = await refresh();
      const savedProfile = updated.students.find((item) => item.id === selected);
      if (savedProfile) setProfileDraft({ ...savedProfile });
      setSaved(true);
    } catch (e) {
      report(e);
    } finally {
      setProfileSaving(false);
    }
  }
  function beginCalibration() {
    if (!video.current || !cameraOn) {
      setError('請先開啟相機。');
      return;
    }
    setDraftCorners(cameraSettings.corners.map((p) => [...p] as Point));
    setCameraEditing(true);
  }
  function applyCalibration() {
    try {
      homography(draftCorners);
      updateCameraSettings({ corners: draftCorners.map((p) => [...p] as Point) });
      setCameraEditing(false);
    } catch (e) {
      report(e);
    }
  }
  function moveCorner(index: number, x: number, y: number) {
    setDraftCorners((old) =>
      old.map((p, i) =>
        i === index ? ([Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))] as Point) : p,
      ),
    );
  }
  function cancelSelection() {
    focusStart.current = null;
    setFocusPicking(false);
  }
  function showSelection(canvas: HTMLCanvasElement, end: Point) {
    const box = selectionBox.current;
    const start = focusStart.current;
    if (!box || !start) return;
    const scale = Math.min(canvas.clientWidth / canvas.width, canvas.clientHeight / canvas.height);
    const width = canvas.width * scale, height = canvas.height * scale;
    Object.assign(box.style, {
      display: 'block',
      left: `${(canvas.clientWidth - width) / 2 + Math.min(start[0], end[0]) * width}px`,
      top: `${(canvas.clientHeight - height) / 2 + Math.min(start[1], end[1]) * height}px`,
      width: `${Math.abs(start[0] - end[0]) * width}px`,
      height: `${Math.abs(start[1] - end[1]) * height}px`,
    });
  }
  function previewPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): Point {
    const box=canvas.getBoundingClientRect();
    const scale=Math.min(box.width/Math.max(1,canvas.width),box.height/Math.max(1,canvas.height));
    const width=canvas.width*scale,height=canvas.height*scale;
    const x=(clientX-box.left-(box.width-width)/2)/Math.max(1,width);
    const y=(clientY-box.top-(box.height-height)/2)/Math.max(1,height);
    return [Math.max(0,Math.min(1,x)),Math.max(0,Math.min(1,y))];
  }
  async function demoBoard() {
    const box = boardRef.current?.getBoundingClientRect();
    if (!box || !window.desktop) return;
    try {
      await window.desktop.board(
        '<h1>把一個大問題，分成小步驟。</h1><p>這是白板的 JavaScript 互動測試。</p><button id="step">我想一想</button><p id="hint"></p><script>document.getElementById("step").onclick=()=>document.getElementById("hint").textContent="先圈出題目已經告訴你的數字。";</script>',
        {
          x: box.x + 1,
          y: box.y + 1,
          width: Math.max(0, box.width - 2),
          height: Math.max(0, box.height - 2),
        },
      );
    } catch (e) { report(e); }
  }
  const today = new Date().toLocaleDateString('sv-SE');
  const events = (school?.events ?? [])
    .filter((e) => e.date >= today)
    .slice(0, 3);
  let calibrationError = '';
  if (cameraEditing) {
    try {
      homography(draftCorners);
    } catch (e) {
      calibrationError = e instanceof Error ? e.message : String(e);
    }
  }
  const micActionLabel = micOn ? '關閉麥克風' : '開啟麥克風';
  const voiceReady = online && micOn && !reconnecting && nativeVoiceStatus === 'connected';
  const listenText = reconnecting ? '正在重新連線，現在不能說話'
    : nativeVoiceStatus === 'error' ? '訂閱語音中斷，請重新連接語音'
    : !online ? '教學服務尚未連線'
    : !micOn && nativeVoiceStatus === 'off' ? '開啟麥克風即可連接語音'
    : nativeVoiceStatus !== 'connected' ? '正在連接訂閱語音，請稍候'
    : interactionMode === 'listening' ? '老師先聽你說完。麥克風開啟時會繼續收音。'
    : interactionMode === 'closing' ? '本堂正在收尾，可按「繼續對談」恢復'
    : speaking ? (micOn ? '老師說話中，你也可以直接開口。' : '老師說話中，麥克風已關閉')
    : !micOn ? '麥克風已關閉'
    : thinking ? '老師正在思考'
    : '現在可以說話';
  return (
    <div className="app">
      <video ref={video} autoPlay playsInline muted className="camera-source" aria-hidden="true" />
      <header className="topbar" inert={parent}>
        <div className="brand">
          <span className="brand-icon">
            <Leaf size={23} />
          </span>
          伴讀<span className="brand-en">AI Tutor</span>
        </div>
        <div className="top-actions">
          {finalization ? (
            <span className="pill"><span className="dot" />課後整理中</span>
          ) : sid ? (
            <>
              <span className="pill">
                <span className={online ? 'dot' : 'dot off'} />
                {online ? 'AI 陪讀已連線' : reconnecting ? '重新連線中' : busy ? '正在連線' : '本機工作區'}
              </span>
              <span className="clock">
                {Math.floor(elapsed / 60)
                  .toString()
                  .padStart(2, '0')}
                :{(elapsed % 60).toString().padStart(2, '0')}
              </span>
              {!full && (
                <button
                  className="icon-button"
                  aria-label="返回全螢幕"
                  onClick={() => void window.desktop?.focus(true).catch(report)}
                >
                  <Maximize size={18} />
                </button>
              )}
            </>
          ) : (
            <>
              <span className="desktop-label"><CalendarDays size={16} />
                {new Date().toLocaleDateString('zh-TW', { month: 'long', day: 'numeric', weekday: 'short' })}
              </span>
              <button
                ref={parentTrigger}
                className="text-button"
                disabled={busy || profileSaving || !student.id}
                onClick={() => openParent()}
              >
                <Settings size={16} />
                家長設定
              </button>
            </>
          )}
        </div>
      </header>
      {error && (
        <div className="alert" role="alert">
          {error}
          <button aria-label="關閉訊息" onClick={() => setError('')}>
            <X size={16} />
          </button>
        </div>
      )}
      {!startupChecked ? (
        <main className="finalization-page" role="status">
          <div className="finalization-card startup-card">
            <div className="brand-icon"><Leaf size={28} aria-hidden="true" /></div>
            <h1>準備一段安心的陪伴</h1>
            <p>正在載入學生資料，並確認上次課程狀態…</p>
            <div className="finalization-spinner" aria-hidden="true" />
          </div>
        </main>
      ) : startupError ? (
        <main className="finalization-page">
          <div className="finalization-card" role="alert">
            <h1>無法確認課程狀態</h1>
            <p>請重新連接本機服務，確認上次課後整理是否完成。</p>
            <button onClick={() => window.location.reload()}>重新檢查</button>
          </div>
        </main>
      ) : finalization ? (
        <main className="finalization-page" aria-live="polite">
          <div className="finalization-card" role="status">
            <div className="eyebrow">課後整理</div>
            <h1>{finalization.state === 'completed' ? '本次紀錄已整理完成'
              : finalization.state === 'failed' ? '課後整理尚未完成'
              : finalization.stage === 'stopping' ? '正在保存本次陪讀紀錄'
              : finalization.stage === 'saving' ? '正在核對並保存學習摘要'
              : finalization.progress ? `課後整理已完成 ${finalization.progress.completed}／${finalization.progress.total} 個步驟`
              : finalization.online ? '老師正在課後整理學習資料'
              : '正在保存本次紀錄'}</h1>
            <p>{finalization.state === 'completed' ? '即將返回開始畫面。'
              : finalization.state === 'failed'
              ? finalization.error || (finalization.snapshot_saved
                ? '本次紀錄已保存，課後整理未完成。'
                : '尚未確認本次紀錄已保存，請重試保存。')
              : finalizationWaitSeconds >= 30
                ? finalization.snapshot_saved
                  ? '仍在整理。本次紀錄已保存，請保持程式開啟；完成後會自動返回開始畫面。'
                  : '仍在整理。收音、拍照與播音已停止；正在確認本次紀錄的保存狀態。'
              : finalization.snapshot_saved
                ? '紀錄已安全保存。請保持程式開啟，完成後會自動返回開始畫面。'
                : '收音、拍照與播音已停止；正在封存本次資料。'}</p>
            <ol className="finalization-steps">
              {['停止採集與封存','整理學習資料','核對並保存'].map((label,index) => {
                const current = finalization.state === 'failed' ? (finalization.snapshot_saved ? 1 : 0)
                  : finalization.stage === 'stopping' ? 0
                  : finalization.stage === 'summarizing' ? 1
                  : finalization.stage === 'saving' ? 2 : 3;
                return <li key={label} aria-current={index === current ? 'step' : undefined} className={index < current ? 'done' : index === current ? 'current' : ''}>{label}</li>;
              })}
            </ol>
            {finalization.state === 'failed' ? (
              <div className="finalization-actions">
                <button className="primary" onClick={() => void retryFinalization()}>重試整理</button>
                {finalization.snapshot_saved &&
                  <button className="text-button" onClick={() => void dismissFinalization()}>先返回開始畫面</button>}
              </div>
            ) : finalization.state !== 'completed' && <div className="finalization-spinner" aria-hidden="true" />}
          </div>
        </main>
      ) : !sid ? (
        <main className="home" inert={parent}>
          <section className="preflight-camera" aria-label="課前鏡頭設定" inert={busy}>
            <div className="preflight-heading">
              <h1><ScanLine size={23} />書桌鏡頭</h1>
              <span className="preflight-local">
                <ShieldCheck size={15} /> 課前僅在本機預覽
              </span>
            </div>
            <div className="preflight-display">
              <div
                className="preflight-frame"
                style={{
                  aspectRatio: previewRatio,
                  maxWidth: `calc(var(--preview-height) * ${previewRatio})`,
                }}
              >
                <canvas
                  ref={homeCanvas}
                  className={cameraOn && cameraReady ? '' : 'hidden'}
                  aria-label={cameraEditing ? '旋轉後的原始鏡頭' : '老師看到的畫面'}
                />
                {(!cameraOn || !cameraReady) && (
                  <div className="camera-empty" role="status">
                    <div className="camera-placeholder">
                      {cameraLoading || cameraOn ? <LoaderCircle className="spinning" /> : <CameraOff size={28} />}
                    </div>
                    <strong>{cameraOn ? '正在取得鏡頭畫面…' : cameraMessage}</strong>
                    <small>{cameraOn ? '第一次使用時，請允許相機權限。' : cameraLoading ? '請將作業放在鏡頭下方。' : '可以先開始陪讀，課堂中隨時能開啟鏡頭。'}</small>
                  </div>
                )}
                {cameraOn && cameraEditing && (
                  <div className="corner-layer">
                    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                      <polygon
                        points={draftCorners.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
                      />
                    </svg>
                    {draftCorners.map(([x, y], index) => (
                      <button
                        key={index}
                        className="corner-handle"
                        style={{
                          left: `clamp(17px, ${x * 100}%, calc(100% - 17px))`,
                          top: `clamp(17px, ${y * 100}%, calc(100% - 17px))`,
                        }}
                        aria-label={`拍攝範圍第 ${index + 1} 角`}
                        onPointerDown={(e) => {
                          dragCorner.current = index;
                          e.currentTarget.setPointerCapture(e.pointerId);
                        }}
                        onPointerMove={(e) => {
                          if (dragCorner.current !== index) return;
                          const box = e.currentTarget.parentElement!.getBoundingClientRect();
                          moveCorner(
                            index,
                            (e.clientX - box.left) / box.width,
                            (e.clientY - box.top) / box.height,
                          );
                        }}
                        onPointerUp={() => {
                          dragCorner.current = null;
                        }}
                        onPointerCancel={() => {
                          dragCorner.current = null;
                        }}
                        onKeyDown={(e) => {
                          const delta = e.shiftKey ? 0.02 : 0.005;
                          const offset: Record<string, Point> = {
                            ArrowLeft: [-delta, 0],
                            ArrowRight: [delta, 0],
                            ArrowUp: [0, -delta],
                            ArrowDown: [0, delta],
                          };
                          if (offset[e.key]) {
                            e.preventDefault();
                            moveCorner(index, x + offset[e.key][0], y + offset[e.key][1]);
                          }
                        }}
                      >
                        {index + 1}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {cameraOn && cameraReady && !cameraEditing && <span className="camera-badge">
                {isFullFrameCorners(cameraSettings.corners) ? '完整畫面' : '已套用拍攝範圍'}
              </span>}
            </div>
            {cameraEditing && (
              <div className="calibration-tools">
                <div className="calibration-result">
                  <canvas ref={correctedCanvas} aria-label="校正結果預覽" />
                  <span>校正結果預覽</span>
                </div>
                <div className="calibration-actions">
                  <p>拖曳四角圈住作業書頁，讓要讀的字佔據畫面；也可用方向鍵微調，Shift 加快。</p>
                  {calibrationError && (
                    <p className="field-error" role="status">
                      {calibrationError}
                    </p>
                  )}
                  <div className="button-row">
                    <button
                      onClick={() => setDraftCorners(defaultCorners.map((p) => [...p] as Point))}
                    >
                      重選四角
                    </button>
                    <button onClick={() => setCameraEditing(false)}>取消</button>
                    <button
                      className="primary"
                      onClick={applyCalibration}
                      disabled={!!calibrationError}
                    >
                      套用範圍
                    </button>
                  </div>
                </div>
              </div>
            )}
            <div className="camera-setup">
              <label>
                相機
                <select
                  value={cameraDeviceId}
                  onChange={(e) => void switchCamera(e.target.value)}
                  disabled={busy || !cameraDevices.length}
                >
                  {!cameraDevices.length && <option value="">預設相機</option>}
                  {cameraDeviceId && !cameraDevices.some((d) => d.deviceId === cameraDeviceId) && (
                    <option value={cameraDeviceId}>原相機未連接</option>
                  )}
                  {cameraDevices.map((device, index) => (
                    <option key={device.deviceId || index} value={device.deviceId}>
                      {device.label || `相機 ${index + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <button onClick={cameraToggle} disabled={busy}>
                {cameraOn ? <CameraOff size={16} aria-hidden="true" /> : <Camera size={16} aria-hidden="true" />}
                {cameraLoading ? '取消開啟' : cameraWanted && cameraOn ? '關閉鏡頭' : '開啟鏡頭'}
              </button>
              <label>
                旋轉角度
                <select
                  value={cameraSettings.rotation}
                  onChange={(e) => {
                    updateCameraSettings({
                      rotation: Number(e.target.value) as Rotation,
                      corners: defaultCorners.map((p) => [...p] as Point),
                    });
                    setDraftCorners(defaultCorners.map((p) => [...p] as Point));
                    setCameraMessage('方向已變更，請重新檢查拍攝範圍');
                  }}
                  disabled={!cameraOn}
                >
                  {[0, 90, 180, 270].map((n) => (
                    <option key={n} value={n}>
                      {n}°
                    </option>
                  ))}
                </select>
              </label>
              <label>
                微調 {cameraSettings.fineRotation}°
                <input
                  type="range"
                  min={-15}
                  max={15}
                  step={1}
                  value={cameraSettings.fineRotation}
                  onChange={(e) => updateCameraSettings({ fineRotation: Number(e.target.value) })}
                  disabled={!cameraOn}
                />
              </label>
              <label>
                輸出比例
                <select
                  value={cameraSettings.outputAspect}
                  onChange={(e) =>
                    updateCameraSettings({
                      outputAspect: e.target.value as CameraSettings['outputAspect'],
                    })
                  }
                  disabled={!cameraOn}
                >
                  <option value="auto">依拍攝範圍</option>
                  <option value="a4-portrait">A4 直式</option>
                  <option value="a4-landscape">A4 橫式</option>
                </select>
              </label>
              <label className="camera-check">
                <input
                  type="checkbox"
                  checked={cameraSettings.perspectiveEnabled}
                  onChange={(e) => updateCameraSettings({ perspectiveEnabled: e.target.checked })}
                  disabled={!cameraOn}
                />
                梯形修正
              </label>
            </div>
            <div className="camera-setup-footer">
              <button onClick={beginCalibration} disabled={!cameraOn || cameraEditing}>
                <Crop size={16} />調整拍攝範圍
              </button>
              <button
                onClick={() =>
                  updateCameraSettings({ corners: defaultCorners.map((p) => [...p] as Point) })
                }
                disabled={!cameraOn}
              >
                <RotateCcw size={15} />還原完整畫面
              </button>
              <span role="status">
                {cameraOn ? cameraMessage === '鏡頭預覽只在本機處理'
                    ? `${cameraSize.width} × ${cameraSize.height}` : cameraMessage
                  : '未拍攝或傳送影像'}
              </span>
            </div>
            {cameraOn && isFullFrameCorners(cameraSettings.corners) && (
              <p className="camera-quality-warning">
                <BookOpen size={16} aria-hidden="true" />
                <span>小字看不清楚時，可用「調整拍攝範圍」框住書頁。</span>
              </p>
            )}
          </section>
          <section className="start-card">
            <div className="start-card-options" inert={busy || profileSaving}>
            <h2 className="student-heading">今天陪誰一起學？
              {!!boot.students.length && <button className="student-add-toggle" aria-label="新增學生檔案" aria-expanded={showStudentForm} aria-controls="student-create-form"
                onClick={() => setShowStudentForm(value => !value)}><Plus size={15} />{showStudentForm ? '收起' : '新增'}</button>}
            </h2>
            {!boot.students.length && <p role="status">{'歡迎使用伴讀，請先新增學生。'}</p>}
            {(!boot.students.length || showStudentForm) && <form id="student-create-form" className="student-create" onSubmit={event => { event.preventDefault(); void addStudent(); }}>
              <label>學生稱呼<input aria-label="新學生稱呼" maxLength={40} value={newStudentName}
                onChange={event => setNewStudentName(event.target.value)} placeholder="可使用暱稱" /></label>
              <label>年級<select aria-label="新學生年級" value={newStudentGrade}
                onChange={event => setNewStudentGrade(Number(event.target.value))}>
                {Array.from({length: 12}, (_, index) => <option key={index + 1} value={index + 1}>{gradeLabel(index + 1)}</option>)}
              </select></label>
              <button type="submit" disabled={!window.desktop || !startupChecked || startupError || profileSaving || !newStudentName.trim()}>新增學生</button>
              {!boot.students.length && <button type="button" disabled={!window.desktop || !startupChecked || startupError || profileSaving}
                onClick={() => void loadDemo()}>載入合成展示資料</button>}
            </form>}
            <div className="students">
              {boot.students.map((s) => (
                <button
                  key={s.id}
                  className={'student ' + (s.id === selected ? 'selected' : '')}
                  aria-pressed={s.id === selected}
                  onClick={() => setSelected(s.id)}
                >
                  <span className="avatar" aria-hidden="true">
                    {s.id === 'student-test' ? '測' : Array.from(s.name).at(-1)}
                  </span>
                  <span>
                    <b>{s.name}</b>
                    <small>
                      {gradeLabel(s.grade)}{s.id === 'student-test' ? ' · 測試用' : ''}
                    </small>
                    <small className="student-school">{s.school_name || '尚未設定學校'}</small>
                  </span>
                  {s.id === selected && <Check size={17} />}
                </button>
              ))}
            </div>
            <div className="mode-title">陪讀服務</div>
            <div className="modes" role="group" aria-label="對話方式">
              {modes.map(([id, name, sub]) => <button key={id} disabled={busy}
                className={basicVoice === id ? 'active' : ''} aria-pressed={basicVoice === id}
                onClick={() => chooseBasicVoice(id)}>
                <b>{name}</b><small>{sub}</small>{basicVoice === id && <Check size={17} aria-hidden="true" />}
              </button>)}
            </div>
            <label className="field-label" htmlFor="notes">
              給老師的提醒<small>選填，僅限這堂課</small>
            </label>
            <textarea
              id="notes"
              value={notes}
              maxLength={4000}
              onChange={(e) => {
                const value = e.target.value;
                setNoteDrafts((drafts) => ({ ...drafts, [selected]: value }));
              }}
              placeholder="例如，先寫數學第 12 頁，卡住時給提示。"
            />
            <div className="voice-options">
            <details className="preflight-optional" onToggle={(e) => {
              if (!e.currentTarget.open) stopMicCheck();
            }}>
              <summary><Mic size={16} />老師與麥克風 <ChevronRight size={15} /></summary>
            <div className="teacher-config">
              <label className="field-label">
                老師名字
                <input
                  type="text"
                  value={teacherName}
                  maxLength={40}
                  onChange={(e) => setTeacherName(e.target.value)}
                  placeholder={boot.teacher_defaults?.[selected]?.teacher_name || '老師'}
                />
              </label>
            </div>
            <div className="mic-check">
              <div>
                <b>麥克風檢查</b>
                <small>只顯示本機音量，不錄音或上傳</small>
              </div>
              <select
                aria-label="麥克風來源"
                value={micDeviceId}
                onChange={(e) => {
                  stopMicCheck();
                  setMicDeviceId(e.target.value);
                }}
              >
                <option value="">系統預設麥克風</option>
                {micDevices
                  .filter((d) => d.deviceId)
                  .map((device, index) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.label || `麥克風 ${index + 1}`}
                    </option>
                  ))}
              </select>
              <button onClick={toggleMicCheck} disabled={busy}>
                {micChecking ? '停止檢查' : '測試麥克風'}
              </button>
              <meter min="0" max="100" value={micLevel} aria-label="麥克風音量" />
              <span>喇叭使用 Windows 預設輸出。</span>
            </div>
            </details>
            {basicVoice === 'codex' && <label className="backend-row">Codex 老師聲線
              <select aria-label="Codex 老師聲線" value={codexVoice} disabled={busy}
                onChange={event => chooseCodexVoice(event.target.value)}>
                <option value="">服務預設</option>
                {(boot.codex_voice_options ?? []).map(voice => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
              </select>
            </label>}
            </div>
            </div>
            <div className="start-card-actions">
            <div className="mode-status">
              <b role="status">{modeReady ? '開始後會使用所選服務處理課堂資料' :
                boot.capabilities[basicVoice]?.reason || '請從 Windows 桌面程式開啟'}</b>
              {basicVoice === 'agy' && <button className="mode-status-action" disabled={busy}
                onClick={() => void openAgySetup()}>agy 首次設定</button>}
            </div>
            <button className="primary start" aria-busy={busy}
              disabled={!student.id || !startupChecked || startupError || busy || profileSaving || !modeReady}
              onClick={() => void start()}>
              {busy ? '正在準備陪讀…' : '檢查訂閱並開始陪讀'}{' '}
              {busy ? <LoaderCircle className="spinning" size={19} aria-hidden="true" /> : <ArrowRight size={19} aria-hidden="true" />}
            </button>
            {resumable && <button className="secondary" disabled={busy || profileSaving || !startupChecked || !!startupError}
              onClick={() => void start(resumable.id)}>接續上次中斷的陪讀</button>}
            <details className="parent-guide start-guide"><summary>陪讀前的小提醒</summary>
              <p>按 Esc 可離開全螢幕。語音中斷時，可在課堂中重新連接。</p>
              <p>先確認今天的作業與一個學習目標。孩子可以說：「這題我試過了，請給我一個提示。」聽錯或看錯時，請老師重新確認。</p>
              <p>持續卡住、題目看不清或孩子不舒服時，請家長接手。家長設定的學習紀錄可選用短檢查，並核對教學示例與作答。</p>
            </details>
            </div>
          </section>
        </main>
      ) : (
        <main className="workspace native-basic">
          <section className="board-panel">
            <div className="board-heading">
              <div>
                <h2><BookOpen size={21} />{student.name}的學習白板</h2>
              </div>
              <span className="board-tag">
                {lesson.tasks.length ? `完成 ${lesson.tasks.filter((t) => t.status === 'done').length} / ${lesson.tasks.length}` : '今天的練習'}
              </span>
            </div>
            <div className="board" ref={boardRef}>
              <div className="board-empty">
                <div className="board-sprout">
                  <Leaf size={40} strokeWidth={1} />
                </div>
                <h2>{cameraOn ? '把作業放好，我們慢慢來。' : '今天想先看哪一題？'}</h2>
                <p>
                  這裡會留給解題步驟、圖畫，
                  <br />
                  還有你自己想到的好方法。
                </p>
                {!online && (
                  <div className="offline-label">目前為本機工作區，沒有 AI 正在批改作業。</div>
                )}
              </div>
            </div>
            <div className="board-footer">
              <span>按 Esc 離開全螢幕，按 F11 切換顯示。</span>
              <button
                className="text-button"
                onClick={() => {
                  void window.desktop?.closeBoard().catch(report);
                }}
              >
                收起白板內容
              </button>
              {selected === 'student-test' && <button className="text-button" onClick={demoBoard}>
                白板互動測試
              </button>}
            </div>
          </section>
          <aside className="side-panel">
            <section className={'camera-card' + (cameraPreviewExpanded ? ' expanded' : '')}>
              <div className="camera-heading">
                <span>
                  <span className={'dot ' + (!cameraOn ? 'off' : '')} />
                  老師看到的畫面
                </span>
                <button className="camera-preview-toggle" aria-expanded={cameraPreviewExpanded}
                  onClick={() => { cancelSelection(); setCameraPreviewExpanded((value) => !value); }}>
                  {cameraPreviewExpanded ? '收起預覽' : '顯示預覽'}
                </button>
              </div>
              <div className="camera-view">
                <canvas
                  ref={lessonCanvas}
                  className={(cameraOn && cameraReady ? '' : 'hidden') + (focusPicking ? ' focus-picking' : '')}
                  aria-label="老師看到的畫面"
                  onPointerDown={(event) => {
                    if (!focusPicking) return;
                    focusStart.current=previewPoint(event.currentTarget,event.clientX,event.clientY);
                    event.currentTarget.setPointerCapture(event.pointerId);
                    showSelection(event.currentTarget, focusStart.current);
                  }}
                  onPointerMove={(event) => {
                    if (focusPicking && focusStart.current)
                      showSelection(event.currentTarget, previewPoint(event.currentTarget, event.clientX, event.clientY));
                  }}
                  onPointerCancel={cancelSelection}
                  onPointerUp={(event) => {
                    if (!focusPicking || !focusStart.current) return;
                    const end=previewPoint(event.currentTarget,event.clientX,event.clientY);
                    const start=focusStart.current;
                    focusStart.current=null;
                    if (selectionBox.current) selectionBox.current.style.display = 'none';
                    const rect:[number,number,number,number]=[
                      Math.min(start[0],end[0]),Math.min(start[1],end[1]),
                      Math.max(start[0],end[0]),Math.max(start[1],end[1]),
                    ];
                    try {
                      focusCameraSettings(cameraSettings,rect);
                      setFocusRect(rect);
                      setFocusPicking(false);
                      setError('');
                    } catch (error) { report(error); }
                  }}
                />
                {(!cameraOn || !cameraReady) && (
                  <div className="camera-empty">
                    <CameraOff size={28} strokeWidth={1.3} />
                    <span>{cameraOn ? '正在取得畫面' : '鏡頭已關閉'}</span>
                  </div>
                )}
                {focusPicking ? <div className="selection-box" ref={selectionBox} aria-hidden="true" />
                  : cameraOn && <span className="camera-badge">{focusRect ? '已放大題目' :
                    isFullFrameCorners(cameraSettings.corners) ? '完整桌面' : '已套用書頁範圍'}</span>}
              </div>
              <div className="camera-foot">
                <span>{cameraOn && !focusPicking && `每 ${BACKGROUND_CAPTURE_INTERVAL_SECONDS} 秒拍照 · `}共 {captured} 張</span>
                <span>{!cameraOn ? '影像傳送已停止' : focusPicking ? '框選中，暫停定時拍照' :
                  takingPhoto ? '拍照中…' : online ? photoStatus : '僅本機'}</span>
              </div>
              {cameraOn && (
                <div className="camera-focus-actions">
                  <button onClick={() => {
                    if (focusPicking) { cancelSelection(); return; }
                    // Keep the committed crop for captures and cancellation until pointer-up.
                    setFocusPicking(true);
                    setCameraPreviewExpanded(true);
                  }}>{focusPicking ? '取消框選' : focusRect ? '重新框這題' : '放大這題'}</button>
                  {focusRect && !focusPicking && <button onClick={() => setFocusRect(null)}>返回整頁</button>}
                  {focusPicking && <span role="status">在預覽上拖曳，框住要讀的題目與選項。</span>}
                </div>
              )}
            </section>
            <section className="conversation">
              <div className="conversation-heading">
                陪讀紀錄
                <span aria-live="polite">
                  {thinking ? activeTeacherName + '正在整理提示…' : '本次'}
                </span>
              </div>
              {lesson.tasks.length > 0 && (
                <div className="lesson-list">
                  <div className="lesson-label">
                    {lesson.all_done ? '今天的清單已完成，可以按「結束」' : '今天的作業'}
                    {!lesson.confirmed && (
                      <button
                        disabled={reconnecting}
                        onClick={() => teaching.current?.lesson('confirm')}
                      >
                        確認這份清單
                      </button>
                    )}
                  </div>
                  {lesson.tasks.map((task) => (
                    <label key={task.id}>
                      <input
                        type="checkbox"
                        checked={task.status === 'done'}
                        disabled={!lesson.confirmed || reconnecting}
                        onChange={(e) => {
                          const status = e.target.checked ? 'done' : 'todo';
                          setLesson((current) => ({
                            ...current,
                            tasks: current.tasks.map((t) =>
                              t.id === task.id ? { ...t, status } : t,
                            ),
                          }));
                          teaching.current?.lesson(status, task.id);
                        }}
                      />
                      <span>{task.title}</span>
                    </label>
                  ))}
                </div>
              )}
              <div className="messages" role="log" aria-label="陪讀對話" aria-live="polite" aria-relevant="additions text" tabIndex={0}>
                {lessonNotes && <div className="system-note">{lessonNotes}</div>}
                <div className="assistant-row">
                  <span className="tiny-avatar">
                    <Leaf size={15} />
                  </span>
                  <div className="bubble">
                    {online
                      ? activeTeacherName + '已連線。先讓我們確認今天的作業範圍。'
                      : '工作區已準備好。AI 教學服務尚未啟用，這段期間不會自動判斷答案或產生學習評語。'}
                  </div>
                </div>
                {messages
                  .filter((message) => message.text)
                  .map((message) => (
                    <div
                      className={
                        'assistant-row ' + (message.role === 'user' ? 'student-message' : '')
                      }
                      key={message.id}
                    >
                      <span className="tiny-avatar">
                        <Volume2 size={15} />
                      </span>
                      <div className="bubble">
                        {message.text}
                        {message.status && <small>{message.status}</small>}
                      </div>
                    </div>
                  ))}
                <div ref={messagesEnd} />
              </div>
              {(online || reconnecting) && (
                <form
                  className="text-reply"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (reconnecting || !typed.trim()) return;
                    const value = typed.trim();
                    void (async () => {
                      if (!teaching.current) throw Error('教學連線尚未就緒，文字沒有送出');
                      teaching.current.text(value);
                      micRequest.current++;
                      micPending.current = false;
                      teaching.current.setMic(false);
                      micEnabled.current=false;
                      mic.current?.getTracks().forEach((track) => (track.enabled=false));
                      setMicOn(false);
                      setTyped(current => current.trim() === value ? '' : current);
                    })().catch(report);
                  }}
                >
                  <input
                    aria-label="用文字求助"
                    placeholder={`也可以打字告訴${activeTeacherName}…`}
                    maxLength={4000}
                    value={typed}
                    disabled={reconnecting}
                    onChange={(e) => setTyped(e.target.value)}
                  />
                  <button aria-label="送出文字" disabled={reconnecting || !typed.trim()}>
                    <ArrowRight size={16} />
                  </button>
                </form>
              )}
              <div className={'listen-status ' + (voiceReady ? 'ready' : 'busy')} role="status" aria-live="polite">
                <span className={'dot ' + (!voiceReady ? 'off' : '')} />
                {listenText}
              </div>
              {agyProposal && <div className="agy-board-review" role="group" aria-label={agyProposal.tool.startsWith('record_learning') ? '待確認學習紀錄' : agyProposal.tool === "update_homework_plan" ? "待確認作業清單" : "待確認白板"}>
                <b>{agyProposal.tool.startsWith('record_learning') ? '老師提議保存這次學習線索' : agyProposal.tool === "update_homework_plan" ? "老師提議更新作業清單" : "老師提議寫到白板"}</b>
                <ul>{agyProposal.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
                <button disabled={reconnecting} onClick={() => { const id = agyProposal.id; setAgyProposal(null); teaching.current?.confirmAgyTool(id, true); }}>確認寫入</button>
                <button disabled={reconnecting} onClick={() => { const id = agyProposal.id; setAgyProposal(null); teaching.current?.confirmAgyTool(id, false); }}>略過</button>
              </div>}
              {online && <div className="interaction-controls">
                <>
                  <span role="status">訂閱語音：{({off:'尚未連接',connecting:'連接中…',connected:'已連接',error:'連線中斷'} as Record<string,string>)[nativeVoiceStatus] ?? nativeVoiceStatus}</span>
                  <button disabled={reconnecting || nativeVoiceStatus === 'connecting' || (!micOn && !mic.current)}
                    onClick={() => void teaching.current?.restartNativeVoice().catch(report)}>重新連接語音</button>
                  {basicVoice === 'codex' && <label>老師聲線
                    <select aria-label="課中 Codex 老師聲線" value={codexVoice}
                      disabled={reconnecting || nativeVoiceStatus==='connecting'} onChange={e=>chooseCodexVoice(e.target.value,true)}>
                      <option value="">服務預設</option>
                      {(boot.codex_voice_options ?? []).map(voice=><option key={voice.id} value={voice.id}>{voice.label}</option>)}
                      {codexVoice && !(boot.codex_voice_options ?? []).some(voice=>voice.id===codexVoice) &&
                        <option value={codexVoice} disabled>先前聲線：{codexVoice}</option>}
                    </select>
                  </label>}
                </>
                <button disabled={reconnecting} aria-pressed={interactionMode === 'listening'}
                  onClick={() => teaching.current?.interaction(interactionMode === 'normal' ? 'listening' : 'normal')}>
                  {interactionMode === 'normal' ? '先聽我說完' : '繼續對談'}
                </button>
                <label>目前說話的人
                  <select aria-label="目前說話的人" value={inputSpeaker} disabled={reconnecting}
                    onChange={e => { setInputSpeaker(e.target.value); teaching.current?.interaction(interactionMode,e.target.value); }}>
                    <option value="unknown">尚未指定</option><option value="student">學生</option>
                    <option value="parent">家長</option><option value="onsite_teacher">現場老師</option>
                  </select>
                </label>
              </div>}
            </section>
            {speaking && <button className="native-stop-speech"
              disabled={reconnecting || nativeVoiceStatus !== 'connected'}
              onClick={() => void teaching.current?.interrupt(micEnabled.current).catch(report)}>
              停止老師說話
            </button>}
            <div className="controls">
              <button
                className={!micOn ? 'muted' : ''}
                onClick={toggleMic}
                disabled={reconnecting}
                aria-label={micActionLabel}
              >
                {micOn ? <Mic /> : <MicOff />}
                <span>{micActionLabel}</span>
              </button>
              <button onClick={cameraToggle} disabled={reconnecting}>
                {cameraOn ? <Camera /> : <CameraOff />}
                <span>{cameraOn ? '關鏡頭' : '開鏡頭'}</span>
              </button>
              <button className="end" onClick={end}>
                <Square size={19} />
                <span>結束</span>
              </button>
            </div>
          </aside>
        </main>
      )}
      {parent && (
        <div className="modal-backdrop">
          <section ref={parentDialog} className="parent-modal" role="dialog" aria-modal="true" aria-label="家長設定">
            <header>
              <div>
                <h2><Settings size={21} />家長設定</h2>
              </div>
              <button className="icon-button" aria-label="關閉設定" onClick={closeParent} disabled={profileSaving}>
                <X />
              </button>
            </header>
            <div className="profile-selector">
              {boot.students.map((s) => (
                <button
                  className={selected === s.id ? 'active' : ''}
                  key={s.id}
                  aria-pressed={selected === s.id}
                  disabled={profileSaving}
                  onClick={() => switchParentStudent(s)}
                >
                  {s.name}
                </button>
              ))}
            </div>
            <nav role="tablist" aria-label="家長設定頁面">
              {[
                ['profile', '個人檔案'],
                ['history', '學習紀錄'],
                ['school', '學校與課綱'],
              ].map(([id, label]) => (
                <button
                  className={tab === id ? 'active' : ''}
                  key={id}
                  role="tab"
                  id={`parent-tab-${id}`}
                  tabIndex={tab === id ? 0 : -1}
                  aria-selected={tab === id}
                  aria-controls="parent-tab-panel"
                  disabled={profileSaving}
                  onKeyDown={(event) => {
                    const tabs = Array.from(event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'));
                    const index = tabs.indexOf(event.currentTarget);
                    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                      : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
                      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
                    if (next < 0) return;
                    event.preventDefault();
                    tabs[next].focus();
                  }}
                  onClick={() => switchParentTab(id)}
                >
                  {label}
                </button>
              ))}
            </nav>
            <div className="modal-content" id="parent-tab-panel" role="tabpanel" aria-labelledby={`parent-tab-${tab}`} tabIndex={0}>
              {tab === 'profile' ? (
                <>
                  <div className="profile-grid" inert={profileSaving}>
                  <label className="field-label">
                    稱呼
                    <input
                      value={draft.name}
                      maxLength={40}
                      onChange={(e) => {
                        setProfileDraft({ ...draft, name: e.target.value });
                        setSaved(false);
                      }}
                    />
                  </label>
                  <label className="field-label">
                    {selected === 'student-test' ? '測試目標年級' : '年級'}
                    <select
                      value={draft.grade}
                      onChange={(e) => {
                        setProfileDraft({ ...draft, grade: Number(e.target.value) });
                        setSaved(false);
                      }}
                    >
                      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((g) => (
                        <option key={g} value={g}>
                          {gradeLabel(g)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field-label">
                    學校
                    <input
                      value={draft.school_name ?? ''}
                      maxLength={100}
                      onChange={(e) => {
                        setProfileDraft({ ...draft, school_name: e.target.value });
                        setSaved(false);
                      }}
                      placeholder="輸入學校名稱；留空表示尚未設定"
                    />
                  </label>
                  <label className="field-label">
                    家長提供的引導偏好
                    <textarea
                      value={draft.preferences}
                      maxLength={4000}
                      onChange={(e) => {
                        setProfileDraft({ ...draft, preferences: e.target.value });
                        setSaved(false);
                      }}
                      placeholder="例如：先用具體圖形，再解釋算式。"
                    />
                  </label>
                  </div>
                  {selected === 'student-test' && (
                    <p className="muted-copy">
                      測試專用學生的稱呼、年級與偏好會保留。測試過程不會累積長期課綱評估。
                    </p>
                  )}
                  <div className="button-row profile-save-bar">
                    <button className="primary" onClick={() => void saveProfile()}
                      disabled={!profileDirty || profileSaving}>
                      {profileSaving ? '儲存中…' : '儲存檔案'}
                    </button>
                    {profileDirty && <button onClick={() => { setProfileDraft({ ...student }); setSaved(false); }}>
                      放棄修改
                    </button>}
                    {profileDirty && <span role="status">尚未儲存</span>}
                    {saved && <span role="status"><Check size={14} aria-hidden="true" /> 已儲存</span>}
                  </div>
                </>
              ) : tab === 'history' ? (
                <>
                  {selected === 'student-test' && (
                    <div
                      style={{
                        marginBottom: '16px',
                        background: '#f5f7f3',
                        border: '1px solid #d4ded0',
                        padding: '12px',
                        borderRadius: '8px',
                      }}
                    >
                      <b style={{ display: 'block', marginBottom: '4px' }}>測試模式</b>
                      <p className="muted-copy" style={{ margin: '0 0 10px 0', fontSize: '13px' }}>
                        測試同學會保留文字對話、課程摘要與工作區檔案。每堂課的 AI 輸入輸出與除錯紀錄保留 72 小時，復盤照片也會隨紀錄到期。不累積長期課綱概念評估。
                      </p>
                      <button
                        className="text-button"
                        onClick={() => {
                          if (
                            confirm(
                              '確定要清除測試同學的所有測試歷程、相片與工作區檔案嗎？（引導偏好仍會保留）',
                            )
                          ) {
                            request(`/students/${selected}/history`, undefined, 'DELETE')
                              .then(async () => {
                                await reloadHistory(selected);
                              })
                              .catch(report);
                          }
                        }}
                      >
                        清除測試紀錄與工作區
                      </button>
                    </div>
                  )}
                  {history ? (
                    <div className="history">
                      <p>共 {history.sessions.length} 次紀錄。</p>
                      <LearningMemory
                        studentId={selected}
                        profile={history.learning_profile ?? []}
                        evidence={history.learning_evidence ?? []}
                        refresh={() => reloadHistory(selected)}
                        report={report}
                      />
                      <PracticePanel key={selected} studentId={selected} sessions={history.sessions} report={report}/>
                      {history.learning_context?.map((summary: any) => (
                        <article className="learning-summary" key={summary.session_id}>
                          <b>
                            {new Date(summary.recorded_at).toLocaleDateString('zh-TW')} ·
                            下次陪讀參考
                          </b>
                          <p>
                            {summary.tasks?.length
                              ? summary.tasks
                                  .map(
                                    (task: any) =>
                                      `${task.status === 'done' ? '已回報完成' : '待完成'}：${task.title}`,
                                  )
                                  .join('；')
                              : '尚未確認作業清單'}
                          </p>
                          {summary.student_questions?.length > 0 && (
                            <p>最近求助／對話：{summary.student_questions.join('；')}</p>
                          )}
                          {summary.heard_guidance?.length > 0 && (
                            <p>已播放的引導：{summary.heard_guidance.join('；')}</p>
                          )}
                          {summary.analysis && ([
                            ['highlights','本次重點'],['difficulties','遇到的困難'],
                            ['guidance','引導與效果'],['next_steps','下次建議'],
                            ['uncertainties','仍待核對'],
                          ] as const).map(([key,label]) =>
                            summary.analysis[key]?.length > 0 && (
                              <div key={key} className="summary-section">
                                <b>{label}</b>
                                <ul>{summary.analysis[key].map((item: any, index: number) => (
                                  <li key={`${key}-${index}`}>
                                    {item.text}
                                    <details>
                                      <summary>查看依據</summary>
                                      {item.sources.map((id: string) => {
                                        const source = history.summary_sources?.[id];
                                        return <p key={id}>{source
                                          ? `${new Date(source.at).toLocaleString('zh-TW')} · ${source.text || '本次紀錄'}`
                                          : '來源紀錄目前無法顯示'}</p>;
                                      })}
                                    </details>
                                  </li>
                                ))}</ul>
                              </div>
                            ))}
                          <small>{summary.basis}</small>
                        </article>
                      ))}
                      {history.finalizations?.filter((item: any) => item.state === 'failed').map((item: any) => (
                        <article className="learning-summary" key={item.session_id}>
                          <b>課後整理未完成</b>
                          <p>本次紀錄仍可查看；AI 結論尚未產生。</p>
                          <button onClick={() => void request(`/sessions/${item.session_id}/finalization/retry`,{})
                            .then(() => reloadHistory(selected)).catch(report)}>重試整理</button>
                        </article>
                      ))}
                      {history.sessions.map((s: any) => (
                        <div className="history-row" key={s.id}>
                          <span>{new Date(s.started).toLocaleString('zh-TW')}</span>
                          <span>
                            {modes.find(([id]) => s.mode === 'basic' && id === s.basic_voice)?.[1] ??
                              ({ basic: '基本陪讀', gpt: 'GPT Live', gemini: 'Gemini Live' }[s.mode as 'basic' | 'gpt' | 'gemini'] ?? s.mode)}
                            {' · '}
                            {{ ended: '已結束', interrupted: '中斷', finalizing: '整理中', active: '進行中' }[s.status as 'ended' | 'interrupted' | 'finalizing' | 'active'] ?? s.status}
                            {(s.status === 'ended' || s.status === 'interrupted') && (
                              <button className="text-button" onClick={() => void request(
                                `/students/${selected}/sessions/${s.id}/context`,
                                { include: !s.context_included,
                                  reason: s.context_included ? '家長標記待複核' : '' }, 'PUT',
                              ).then(() => reloadHistory(selected)).catch(report)}>
                                {s.context_included ? '下次不引用此課' : '恢復下次參考'}
                              </button>
                            )}
                          </span>
                          <span>
                            {(() => {
                              const sessionInfo = s.usage;
                              const cost = sessionInfo?.cost;
                              if (!cost) return '費用尚未結算';
                              if (cost.voice_engine === 'codex' || cost.voice_engine === 'agy') return `訂閱語音連接約 ${Math.ceil((cost.subscription_voice_seconds ?? 0)/60)} 分鐘；實際額度請以帳號為準`;
                              if (cost.status === 'no_api_calls') return '未呼叫 API';
                              const imageApi = cost.vision_api_usage?.length ?? cost.gpt_vision_usage?.length ?? 0;
                              if (cost.mode === 'gemini')
                                return `已記錄 ${cost.gemini_raw_usage_events} 筆語音用量，金額待核對；圖片 API ${imageApi} 次（另計）`;
                              if (cost.mode === 'gpt') {
                                const voice = typeof cost.gpt_voice_estimate === 'number'
                                  ? `語音約 US$${cost.gpt_voice_estimate.toFixed(4)}` : '語音金額待核對';
                                const teaching = cost.gpt_responses_usage?.length ?? 0;
                                const vision = imageApi;
                                const postLesson = sessionInfo?.postLessonCount ?? 0;
                                return `${voice}；教學 API ${teaching} 次、圖片 API ${vision} 次、課後 API ${postLesson} 次（另計）`;
                              }
                              const amount = cost.gpt_voice_estimate ?? cost.groq_estimate_usd;
                              return typeof amount === 'number'
                                ? `轉錄約 US$${amount.toFixed(4)}${imageApi ? `；圖片 API ${imageApi} 次（另計）` : ''}`
                                : '金額待核對';
                            })()}
                          </span>
                        </div>
                      ))}
                      <div className="button-row">
                        <button
                          onClick={() => {
                            const u = URL.createObjectURL(
                              new Blob([JSON.stringify(history, null, 2)], {
                                type: 'application/json',
                              }),
                            );
                            const a = document.createElement('a');
                            a.href = u;
                            a.download = 'learning-history.json';
                            a.click();
                            setTimeout(() => URL.revokeObjectURL(u), 1000);
                          }}
                        >
                          匯出紀錄
                        </button>
                        <button
                          className="danger"
                          onClick={() => {
                            if (confirm('確定刪除此學生所有陪讀紀錄？'))
                              request(`/students/${selected}/history`, undefined, 'DELETE')
                                .then(() => reloadHistory(selected))
                                .catch(report);
                          }}
                        >
                          刪除紀錄
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="muted-copy">正在載入陪讀紀錄…</p>
                  )}
                </>
              ) : tab === 'school' ? (
                <>
                  <div className="school-title">
                    <CalendarDays />
                    <div>
                      <h3>{school?.school ?? '尚未設定學校'}</h3>
                      <p>
                        {school?.year ? `${school.year} 學年度 · ` : ''}
                        {student.name} · {gradeLabel(student.grade)}
                      </p>
                    </div>
                  </div>
                  {(() => {
                    const books = Object.entries(school?.textbooks[String(student.grade)] ?? {});
                    return books.length > 0 ? (
                      <div className="textbooks">
                        {books.map(([subject, publisher]) => (
                          <div key={subject}>
                            <span>{subject}</span>
                            <b>{publisher}</b>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="muted-copy" style={{ marginBottom: '16px' }}>
                        目前尚無{gradeLabel(student.grade)}教科書版本資料。
                      </p>
                    );
                  })()}
                  <h3>接下來的校園日程</h3>
                  {events.length === 0 && (
                    <p className="muted-copy">目前沒有可用的學校行事曆資料。</p>
                  )}
                  {events.map((e, i) => (
                    <div className="calendar-row" key={`${e.date}-${i}`}>
                      <time>{e.date.slice(5).replace('-', ' / ')}</time>
                      <span>
                        {e.name}
                        {e.end ? '（至 ' + e.end.slice(5) + '）' : ''}
                      </span>
                    </div>
                  ))}
                  <p className="muted-copy">
                    {school?.notice ?? '請先到個人檔案設定這位學生的學校。'}
                  </p>
                  {school?.source && (
                    <p className="muted-copy">
                      資料來源：
                      <a href={school.source} target="_blank" rel="noreferrer">
                        學校課程計畫
                      </a>
                    </p>
                  )}
                  <hr />
                  <CurriculumPanel grade={student.grade} />
                </>
              ) : null}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
