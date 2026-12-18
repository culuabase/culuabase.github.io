const APP_VERSION = "0.12";
// CUBASE WEB STUDIO 1.4 — AUDIO CUTTING EDITION
// Tập trung: phát nhạc ổn định, cắt / xoá / dồn đoạn, fade, crossfade, export WAV.

let audioContext = null;
let masterGainNode = null;
let masterAnalyser = null;
let masterVolume = 1;
let tracks = [];
let selectedTrack = null;
let selectedClip = null;
let selectedClips = new Set();
let trackCounter = 0;
let trackHeight = 104;
let currentProjectId = null;
const DB_NAME = "CubaseWebStudioDB";
const DB_VERSION = 1;
const PROJECT_STORE = "projects";

let pixelsPerSecond = 80;
let playPosition = 0;
let isPlaying = false;
let isStarting = false;
let playbackStartTime = 0;
let playbackStartPosition = 0;

let activeSources = [];           // [{source, gain}]
let trackNodes = new Map();       // track -> {gain, panner}  (chỉ tồn tại khi đang phát)
let animationFrame = null;
let dragState = null;
let micStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let isRecording = false;
let recordingStartPosition = 0;
let recordingTrack = null;
let activeTool = "select";
let rangeSelection = null;
let masterMeterEl = null;
let clipboard = [];
const locators = { left: 0, right: 0, auto: true };
const markers = [];   // { id, t, name }
let markerSeq = 0;
const loopOn = () => !!$("loopToggle")?.checked && locators.right - locators.left > 0.01;
let meterLevel = 0;

const $ = id => document.getElementById(id);
const lanesElement = $("lanes");
const tracksElement = $("tracks");
const timelineElement = $("timeline");
const timelineContent = $("timelineContent");
const rulerElement = $("ruler");
const playheadElement = $("playhead");

const PWR_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1v4.5M3.2 3a4 4 0 1 0 5.6 0" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const TRACK_COLORS = ["#4a86c5", "#43a08c", "#c28a3a", "#9a64b8", "#c85d68", "#78a94a", "#c9a53a", "#5a73c2"];
function lighten(hex, k) { const n = parseInt(hex.slice(1), 16); const f = v => Math.round(v + (255 - v) * k); return "rgb(" + f(n >> 16) + "," + f((n >> 8) & 255) + "," + f(n & 255) + ")"; }
const MIN_CLIP_DURATION = 0.05;   // độ dài tối thiểu khi trim
const SPLIT_EPS = 0.002;          // khoảng cách tối thiểu tới mép clip khi cắt
const MIN_TIMELINE_WIDTH = 12000;
const MIN_PPS = 0.5, MAX_PPS = 3000;     // zoom xa nhất / gần nhất (px mỗi giây)
const fmtPps = v => (v < 10 ? v.toFixed(1) : String(Math.round(v))) + " px/s";
const HISTORY_LIMIT = 80;

// ───────────────────────── UNDO / REDO ─────────────────────────
let undoStack = [];
let redoStack = [];

function captureEditState() {
    return tracks.map(track => ({
        track,
        clips: track.clips.map(clip => ({
            clip, start: clip.start, sourceOffset: clip.sourceOffset, duration: clip.duration,
            fadeIn: clip.fadeIn || 0, fadeOut: clip.fadeOut || 0, muted: !!clip.muted, gain: clip.gain ?? 1
        }))
    }));
}
let projectDirty = false;
function pushSnapshot(snapshot) {
    projectDirty = true;
    undoStack.push(snapshot);
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    redoStack.length = 0;
    updateHistoryButtons();
}
function restoreEditState(state) {
    const keepAll = new Set(state.flatMap(({ clips }) => clips.map(item => item.clip)));
    allClips().forEach(clip => { if (!keepAll.has(clip)) clip.element?.remove(); });
    state.forEach(({ track, clips }) => {
        track.clips = clips.map(item => {
            Object.assign(item.clip, {
                start: item.start, sourceOffset: item.sourceOffset, duration: item.duration,
                fadeIn: item.fadeIn, fadeOut: item.fadeOut, muted: item.muted, gain: item.gain
            });
            item.clip.track = track;
            item.clip.element?.style.setProperty("--tc", track.color);
            if (!item.clip.element || !item.clip.element.isConnected) renderClip(item.clip);
            else if (item.clip.element.parentElement !== track.lane) track.lane.appendChild(item.clip.element);
            return item.clip;
        });
        track.clips.forEach(c => updateClipDisplay(c));
    });
    selectedClips.clear(); selectedClip = null;
    document.querySelectorAll(".audio-clip.selected").forEach(el => el.classList.remove("selected"));
    updateSelectionStatus();
    afterEdit();
}
function undoEdit() {
    if (!undoStack.length) return;
    redoStack.push(captureEditState());
    restoreEditState(undoStack.pop());
    updateHistoryButtons(); setStatus("Undo");
}
function redoEdit() {
    if (!redoStack.length) return;
    undoStack.push(captureEditState());
    restoreEditState(redoStack.pop());
    updateHistoryButtons(); setStatus("Redo");
}
function updateHistoryButtons() {
    const u = $("undoButton"), r = $("redoButton");
    if (u) u.disabled = !undoStack.length;
    if (r) r.disabled = !redoStack.length;
}

// ───────────────────────── AUDIO ENGINE ─────────────────────────
function getAudioContext() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        masterGainNode = audioContext.createGain();
        masterGainNode.gain.value = masterVolume;
        masterAnalyser = audioContext.createAnalyser();
        masterAnalyser.fftSize = 1024;
        masterGainNode.connect(masterAnalyser);
        masterAnalyser.connect(audioContext.destination);
        ensureFxWorklet(audioContext).then(() => refreshChannelAudio()).catch(() => {});
    }
    return audioContext;
}

// Trình duyệt chỉ cho phát âm thanh sau một thao tác của người dùng: mở khoá ngay lần chạm đầu tiên.
function unlockAudio() {
    try {
        const ctx = getAudioContext();
        if (ctx.state !== "running") ctx.resume().catch(() => {});
        // iOS/Safari: phát một buffer câm để mở khoá hoàn toàn
        const silent = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silent; src.connect(ctx.destination); src.start(0);
    } catch (error) { console.warn("unlockAudio", error); }
}
["pointerdown", "keydown", "touchend"].forEach(type =>
    document.addEventListener(type, unlockAudio, { once: false, passive: true, capture: true }));

function decodeBuffer(ctx, arrayBuffer) {
    // Dạng callback chạy được cả trên Safari cũ.
    return new Promise((resolve, reject) => {
        const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
        if (p && p.catch) p.catch(reject);
    });
}

// Peak cache để vẽ waveform nhanh dù clip dài.
const PEAK_BLOCK = 64;
const peakCache = new WeakMap();
// Trả về mảng peaks theo từng kênh (tối đa 2): mỗi phần tử là Float32Array [min,max,min,max,...]
function getPeaks(buffer) {
    let all = peakCache.get(buffer);
    if (all) return all;
    const blocks = Math.ceil(buffer.length / PEAK_BLOCK);
    all = [];
    for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
        const data = buffer.getChannelData(c), peaks = new Float32Array(blocks * 2);
        for (let b = 0; b < blocks; b++) {
            let min = 1, max = -1;
            const end = Math.min(buffer.length, (b + 1) * PEAK_BLOCK);
            for (let i = b * PEAK_BLOCK; i < end; i++) { const v = data[i]; if (v < min) min = v; if (v > max) max = v; }
            peaks[b * 2] = min; peaks[b * 2 + 1] = max;
        }
        all.push(peaks);
    }
    peakCache.set(buffer, all);
    return all;
}

// ───────────────────────── TIME / GRID ─────────────────────────
function tempo() { return Math.max(20, Math.min(300, Number($("tempoInput").value) || 120)); }
function beatsPerBar() { return Number($("signatureInput").value) || 4; }
function beatSeconds() { return 60 / tempo(); }
function secondsPerBar() { return beatsPerBar() * beatSeconds(); }
function setStatus(message) { $("statusText").textContent = message; }
function formatTime(seconds) {
    const minutes = Math.floor(seconds / 60);
    const remaining = seconds % 60;
    return String(minutes).padStart(2, "0") + ":" + remaining.toFixed(2).padStart(5, "0");
}
function updateTransport() {
    $("timeDisplay").textContent = formatTime(playPosition);
    const beats = playPosition / beatSeconds(), bpb = beatsPerBar();
    const bar = Math.floor(beats / bpb) + 1, beat = Math.floor(beats % bpb) + 1, tick = Math.floor((beats % 1) * 480);
    $("playButton").classList.toggle("is-playing", !!isPlaying);
    $("pauseButton").classList.toggle("is-paused", !isPlaying && playPosition > 0.001);
    $("bbtDisplay").textContent = String(bar).padStart(3, "0") + ". " + beat + ". " + String(tick).padStart(3, "0");
}
function updatePlayhead() { playheadElement.style.left = (playPosition * pixelsPerSecond) + "px"; }
let timeMode = true;           // mặc định hiển thị theo thời gian (phút:giây) thay vì nhịp
try { timeMode = localStorage.getItem("cws.timeMode") !== "0"; } catch (_) {}
function gridSeconds() {
    if (timeMode) return Number($("snapTime").value) || 0.1;
    const v = $("snapValue").value;
    return v === "bar" ? secondsPerBar() : beatSeconds() * (Number(v) || 1);
}
function snapTime(seconds) {
    if (!$("snapToggle").checked) return Math.max(0, seconds);
    const grid = gridSeconds();
    return Math.max(0, Math.round(seconds / grid) * grid);
}
function makeId() {
    return window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random());
}
// Toạ độ chuột -> thời gian (đã tính cả phần cuộn ngang của timeline)
function timeFromClientX(clientX) {
    const rect = timelineElement.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left + timelineElement.scrollLeft) / pixelsPerSecond);
}
function projectEnd() {
    return tracks.reduce((m, t) => t.clips.reduce((mm, c) => Math.max(mm, c.start + c.duration), m), 0);
}

// ───────────────────────── MIXER / CHANNEL ─────────────────────────
function trackAudible(track) {
    const hasSolo = tracks.some(item => item.solo);
    return !track.muted && (!hasSolo || track.solo);
}
function refreshChannelAudio() {
    if (!audioContext) return;
    trackNodes.forEach((nodes, track) => {
        nodes.gain.gain.setTargetAtTime(trackAudible(track) ? track.volume : 0, audioContext.currentTime, 0.015);
        nodes.panner.pan.setTargetAtTime(track.pan, audioContext.currentTime, 0.015);
        if (nodes.filters) applyEq(nodes.filters, track, audioContext.currentTime, true);
        nodes.insertIO?.forEach((io, i) => reconcileInsert(audioContext, track, io, track.inserts.slots[i]));
        nodes.sends?.forEach(n => n.g.gain.setTargetAtTime(slotLevel(track, n.slot, n.key), audioContext.currentTime, 0.02));
        try { nodes.gain.channelCount = track.mono ? 1 : 2; nodes.gain.channelCountMode = track.mono ? "explicit" : "max"; nodes.gain.channelInterpretation = "speakers"; } catch (_) {}
    });
}
// ───────────────────────── CUBASE-STYLE FADER (dB) ─────────────────────────
const FADER_STOPS = [[0, -100], [0.04, -60], [0.2, -30], [0.4, -15], [0.6, -6], [0.8, 0], [1, 6]];   // [vị trí, dB]
const FADER_MARKS = [6, 0, -5, -10, -20, -30, -40, -60];
function faderToDb(p) {
    p = Math.max(0, Math.min(1, p));
    if (p < 0.01) return -Infinity;
    for (let i = 1; i < FADER_STOPS.length; i++) {
        const [p1, d1] = FADER_STOPS[i];
        if (p <= p1) { const [p0, d0] = FADER_STOPS[i - 1]; return d0 + (d1 - d0) * (p - p0) / (p1 - p0); }
    }
    return 6;
}
function dbToFader(db) {
    if (!isFinite(db) || db <= -100) return 0;
    db = Math.min(6, db);
    for (let i = 1; i < FADER_STOPS.length; i++) {
        const [p1, d1] = FADER_STOPS[i];
        if (db <= d1) { const [p0, d0] = FADER_STOPS[i - 1]; return p0 + (p1 - p0) * (db - d0) / (d1 - d0); }
    }
    return 1;
}
const dbToGain = db => isFinite(db) ? Math.pow(10, db / 20) : 0;
const gainToDb = g => g <= 0.00001 ? -Infinity : 20 * Math.log10(g);
const fmtDb = db => !isFinite(db) ? "-∞" : (Math.abs(db) < 0.005 ? "0.00" : db.toFixed(2));

// Fader dọc kiểu Cubase: ô dB phía trên, thước chia dB bên trái, nút kéo, đồng hồ mức bên phải.
function makeFader({ height = 150, getDb, onChange }) {
    const CAP = 20;
    const el = document.createElement("div"); el.className = "cfader";
    const box = document.createElement("input"); box.className = "cf-db"; box.type = "text"; box.title = "Gõ giá trị dB (ví dụ -6 hoặc -inf)";
    const body = document.createElement("div"); body.className = "cf-body"; body.style.height = height + "px";
    const scale = document.createElement("div"); scale.className = "cf-scale";
    let lastY = -99;
    FADER_MARKS.forEach(m => {                       // bỏ bớt vạch khi fader thấp để chữ không chồng nhau
        const y = (1 - dbToFader(m)) * (height - CAP) + CAP / 2;
        if (y - lastY < 11) return;
        lastY = y;
        const t = document.createElement("span"); t.textContent = m > 0 ? "+" + m : String(m);
        t.style.top = y + "px"; scale.appendChild(t);
    });
    const track = document.createElement("div"); track.className = "cf-track";
    const groove = document.createElement("div"); groove.className = "cf-groove";
    const cap = document.createElement("div"); cap.className = "cf-cap"; cap.tabIndex = 0; cap.setAttribute("role", "slider");
    track.append(groove, cap);
    const meter = document.createElement("div"); meter.className = "cf-meter"; const bar = document.createElement("i"); meter.appendChild(bar);
    body.append(scale, track, meter);
    el.append(box, body);
    let db = getDb();
    const paint = () => {
        cap.style.top = ((1 - dbToFader(db)) * (height - CAP)) + "px";
        if (document.activeElement !== box) box.value = fmtDb(db);
        cap.setAttribute("aria-valuetext", fmtDb(db) + " dB");
    };
    const commit = v => { db = v; paint(); onChange(db, api); };
    const fromY = clientY => {
        const r = track.getBoundingClientRect();
        const p = 1 - (clientY - r.top - CAP / 2) / (height - CAP);
        commit(faderToDb(p));
    };
    track.addEventListener("pointerdown", e => {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        if (e.ctrlKey || e.metaKey) { commit(0); return; }          // Ctrl+click: về 0 dB
        track.setPointerCapture(e.pointerId);
        fromY(e.clientY);
        const move = ev => fromY(ev.clientY);
        const up = () => { track.removeEventListener("pointermove", move); track.removeEventListener("pointerup", up); track.removeEventListener("pointercancel", up); };
        track.addEventListener("pointermove", move); track.addEventListener("pointerup", up); track.addEventListener("pointercancel", up);
    });
    track.addEventListener("dblclick", () => commit(0));
    cap.addEventListener("keydown", e => {
        const step = e.shiftKey ? 0.1 : 0.5;
        if (e.key === "ArrowUp" || e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); commit(Math.min(6, (isFinite(db) ? db : -100) + step)); }
        else if (e.key === "ArrowDown" || e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); commit(db - step); }
        else if (e.key === "Home") { e.preventDefault(); e.stopPropagation(); commit(0); }
    });
    box.addEventListener("focus", () => box.select());
    box.addEventListener("change", () => {
        const t = box.value.trim().toLowerCase();
        commit(/^-?(inf|∞)/.test(t) || t === "" ? -Infinity : Math.max(-100, Math.min(6, Number(t.replace(",", ".")) || 0)));
        box.blur();
    });
    box.addEventListener("keydown", e => e.stopPropagation());
    const api = {
        el, meter: bar,
        set(newDb) { db = newDb; paint(); },
        setMeter(g) { bar.style.height = (dbToFader(gainToDb(g)) * 100) + "%"; }
    };
    paint();
    return api;
}
const meterStrips = new Set();       // các fader đang hiển thị trên màn hình: { track|null, api }
function registerFader(track, api) { meterStrips.forEach(m => { if (!m.api.el.isConnected) meterStrips.delete(m); }); meterStrips.add({ track, api }); }
function syncTrackFaders(track, source) {
    if (track === selectedTrack && typeof updateInspectorVolume === "function") updateInspectorVolume(); meterStrips.forEach(m => { if (m.track === track && m.api !== source) m.api.set(gainToDb(track.volume)); }); }

let inspectorFader = null;
function buildInspectorFader() {
    const host = $("inspFader"); if (!host) return; host.innerHTML = "";
    inspectorFader = makeFader({
        height: 104,
        getDb: () => gainToDb(selectedTrack ? selectedTrack.volume : 1),
        onChange: (db, api) => { if (!selectedTrack) return; selectedTrack.volume = dbToGain(db); refreshChannelAudio(); syncTrackFaders(selectedTrack, api); }
    });
    host.appendChild(inspectorFader.el);
    registerFader("inspector", inspectorFader);
}

function renderMixer() {
    const host = $("mixerChannels");
    if (!host) return;
    host.innerHTML = "";
    if (!tracks.length) { host.innerHTML = '<div class="mixer-empty">Chưa có track. Hãy thêm Audio Track.</div>'; }
    tracks.forEach(track => {
        const strip = document.createElement("div");
        strip.className = "mixer-strip" + (selectedTrack === track ? " selected" : ""); strip.style.setProperty("--tc", track.color);
        const name = document.createElement("div"); name.className = "mixer-name"; name.textContent = track.name; name.title = track.name;
        const type = document.createElement("div"); type.className = "mixer-type"; type.textContent = track.type === "Audio" ? (track.mono ? "MONO AUDIO" : "STEREO AUDIO") : "MIDI";
        const stripFader = makeFader({
            height: 96,
            getDb: () => gainToDb(track.volume),
            onChange: (db, api) => { track.volume = dbToGain(db); refreshChannelAudio(); syncTrackFaders(track, api); if (selectedTrack === track) inspectorFader.set(db); }
        });
        registerFader(track, stripFader);
        const faderWrap = stripFader.el;
        const pan = document.createElement("input"); pan.className = "mixer-pan"; pan.type = "range"; pan.min = "-100"; pan.max = "100"; pan.value = String(Math.round(track.pan * 100)); pan.title = "Pan";
        pan.addEventListener("input", () => { track.pan = Number(pan.value) / 100; if (selectedTrack === track) $("panInput").value = pan.value; refreshChannelAudio(); });
        const buttons = document.createElement("div"); buttons.className = "mixer-buttons";
        [["M","muted"],["S","solo"]].forEach(([label, prop]) => { const b = document.createElement("button"); b.textContent = label; b.classList.toggle("active", track[prop]); b.addEventListener("click", () => { track[prop] = !track[prop]; syncTrackControls(track); refreshChannelAudio(); renderMixer(); setStatus(track.name + " " + label + (track[prop] ? " On" : " Off")); }); buttons.appendChild(b); });
        if (track.type === "Audio") { const eb = document.createElement("button"); eb.textContent = "EQ"; eb.className = "mixer-eq" + (eqActive(track) ? " eq-on" : ""); eb._track = track; eb.title = "Channel EQ"; eb.addEventListener("click", () => openEq(track)); buttons.appendChild(eb); }
        strip.addEventListener("click", event => { if (event.target === strip || event.target === name || event.target === type) selectTrack(track); });
        strip.append(name, type, faderWrap, pan, buttons); host.appendChild(strip);
    });
    const fxs = document.createElement("div"); fxs.className = "mixer-strip fx"; fxs.style.setProperty("--tc", "#e0a23a");
    const fxName = document.createElement("div"); fxName.className = "mixer-name"; fxName.textContent = "FX 1"; fxName.title = "Kênh FX (Send)";
    const fxType = document.createElement("div"); fxType.className = "mixer-type"; fxType.textContent = "HALL REVERB";
    const fxFader = makeFader({ height: 96, getDb: () => gainToDb(fxReverb.level), onChange: db => { fxReverb.level = dbToGain(db); applyReverbSend(); } });
    const fxBtns = document.createElement("div"); fxBtns.className = "mixer-buttons";
    const fxOn = document.createElement("button"); fxOn.textContent = "ON"; fxOn.classList.toggle("active", fxReverb.on); fxOn.title = "Bật / tắt kênh FX";
    fxOn.addEventListener("click", () => { fxReverb.on = !fxReverb.on; fxOn.classList.toggle("active", fxReverb.on); applyReverbSend(); const w = fxWindows.get("fx:reverb"); if (w) w.sync(); });
    const fxEd = document.createElement("button"); fxEd.textContent = "e"; fxEd.title = "Mở plugin Hall Reverb"; fxEd.style.fontStyle = "italic"; fxEd.addEventListener("click", () => SEND_DESTS.reverb.edit());
    fxBtns.append(fxOn, fxEd); fxs.append(fxName, fxType, fxFader.el, fxBtns); host.appendChild(fxs);
    const master = document.createElement("div"); master.className = "mixer-strip master";
    const masterName = document.createElement("div"); masterName.className = "mixer-name"; masterName.textContent = "Stereo Out";
    const masterType = document.createElement("div"); masterType.className = "mixer-type"; masterType.textContent = "MASTER BUS";
    const masterUi = makeFader({
        height: 96,
        getDb: () => gainToDb(masterVolume),
        onChange: db => { masterVolume = dbToGain(db); if (masterGainNode) masterGainNode.gain.setTargetAtTime(masterVolume, audioContext.currentTime, 0.015); }
    });
    masterMeterEl = masterUi.meter;
    master.append(masterName, masterType, masterUi.el); host.appendChild(master);
}

function syncTrackControls(track) {
    const buttons = track.element.querySelectorAll(".track-controls button");
    buttons[0].classList.toggle("active", track.muted);
    buttons[1].classList.toggle("active", track.solo);
    buttons[2].classList.toggle("record-active", track.armed);
    if (selectedTrack === track) updateInspectorButtons();
}


// ───────────────────────── TRACKS ─────────────────────────
function addTrack(type) {
    trackCounter++;
    const track = {
        id: trackCounter, type, name: type + " " + trackCounter, clips: [],
        muted: false, solo: false, armed: false, mono: false, eq: makeEq(), sendSlots: makeSendSlots(), sendsOn: true, inserts: { on: true, slots: makeInsertSlots() }, volume: 1, pan: 0,
        color: TRACK_COLORS[(trackCounter - 1) % TRACK_COLORS.length],
        height: trackHeight, element: null, lane: null
    };

    const trackElement = document.createElement("div");
    trackElement.className = "track";
    trackElement.style.setProperty("--tc", track.color);
    const name = document.createElement("strong");
    name.textContent = track.name;
    name.title = "Nhấn đúp (hoặc chạm lần nữa khi đã chọn) để đổi tên";
    let wasSel = false, ptype = "mouse";
    name.addEventListener("pointerdown", e => { ptype = e.pointerType; wasSel = selectedTrack === track; });
    let downXY = null;
    name.addEventListener("pointerdown", e => { downXY = [e.clientX, e.clientY]; });
    name.addEventListener("pointerup", e => {
        if (ptype === "touch" && wasSel && downXY && Math.hypot(e.clientX - downXY[0], e.clientY - downXY[1]) < 8 && !name.querySelector("input")) startInlineRename(track);
    });
    name.addEventListener("dblclick", e => { e.stopPropagation(); startInlineRename(track); });
    const subtitle = document.createElement("small");
    subtitle.textContent = type === "Audio" ? "Audio · Stereo" : "MIDI Instrument";

    const controls = document.createElement("div");
    controls.className = "track-controls";
    const mute = document.createElement("button"); mute.textContent = "M"; mute.title = "Mute";
    const solo = document.createElement("button"); solo.textContent = "S"; solo.title = "Solo";
    const record = document.createElement("button"); record.textContent = "●"; record.title = "Record Enable";
    controls.append(mute, solo, record);

    const lane = document.createElement("div");
    lane.className = "lane";

    const resizeGrip = document.createElement("div");
    resizeGrip.className = "track-resize-grip";
    resizeGrip.title = "Kéo để thay đổi chiều cao track";
    resizeGrip.addEventListener("pointerdown", event => {
        event.stopPropagation();
        const startY = event.clientY;
        const startHeight = track.height || trackHeight;
        resizeGrip.setPointerCapture(event.pointerId);
        const move = e => {
            const h = Math.max(64, Math.min(260, startHeight + e.clientY - startY));
            track.height = h;
            trackElement.style.height = h + "px";
            lane.style.height = h + "px";
        };
        const done = () => {
            resizeGrip.removeEventListener("pointermove", move);
            resizeGrip.removeEventListener("pointerup", done);
            resizeGrip.removeEventListener("pointercancel", done);
        };
        resizeGrip.addEventListener("pointermove", move);
        resizeGrip.addEventListener("pointerup", done);
        resizeGrip.addEventListener("pointercancel", done);
    });
    trackElement.append(name, subtitle, controls, resizeGrip);
    trackElement.style.height = track.height + "px";
    lane.style.height = track.height + "px";

    // Nền lane: Range tool kéo vùng chọn, Select tool click vào chỗ trống = bỏ chọn + đặt Playhead
    lane.addEventListener("pointerdown", event => {
        if (event.button !== 0 || pinch || touchPoints.size > 1) return;
        if (activeTool === "range") { startRangeDrag(event, lane, track); return; }
        if (event.target !== lane) return;
        const tap = () => { selectClip(null); selectTrack(track); seekTo(snapTime(timeFromClientX(event.clientX))); };
        if (event.pointerType === "touch") { startTouchPan(event, tap); return; }
        tap();
    });

    track.element = trackElement;
    track.lane = lane;
    trackElement.addEventListener("click", () => selectTrack(track));

    mute.addEventListener("click", event => {
        event.stopPropagation();
        track.muted = !track.muted;
        syncTrackControls(track); refreshChannelAudio(); renderMixer();
        setStatus(track.name + (track.muted ? " Muted" : " Unmuted"));
    });
    solo.addEventListener("click", event => {
        event.stopPropagation();
        track.solo = !track.solo;
        syncTrackControls(track); refreshChannelAudio(); renderMixer();
        setStatus(track.name + (track.solo ? " Solo" : " Solo Off"));
    });
    record.addEventListener("click", event => {
        event.stopPropagation();
        track.armed = !track.armed;
        record.classList.toggle("record-active", track.armed);
        if (selectedTrack === track) updateInspectorButtons();
        setStatus(track.name + (track.armed ? " Record Enabled" : " Record Disabled"));
    });

    tracksElement.appendChild(trackElement);
    lanesElement.appendChild(lane);
    tracks.push(track);
    selectTrack(track);
    renderMixer();
    setStatus("Created " + track.name);
    return track;
}

function selectTrack(track) {
    selectedTrack = track;
    document.querySelectorAll(".track").forEach(element => element.classList.remove("selected"));
    track.element.classList.add("selected");
    $("inspectorTrack").textContent = track.name;
    $("trackNameInput").value = track.name;
    if (inspectorFader) inspectorFader.set(gainToDb(track.volume));
    $("panInput").value = Math.round(track.pan * 100);
    refreshInspector();
    markColor(track);
    updateInspectorButtons();
    renderMixer();
}

function selectClip(clip, additive = false) {
    if (!additive) selectedClips.clear();
    if (clip) {
        if (additive && selectedClips.has(clip)) selectedClips.delete(clip);
        else selectedClips.add(clip);
        selectedClip = selectedClips.has(clip) ? clip : ([...selectedClips].pop() || null);
    } else if (!additive) selectedClip = null;
    paintSelection();
    if (clip && selectedTrack !== clip.track) selectTrack(clip.track);
    updateSelectionStatus();
}
function setSelection(list) {
    selectedClips = new Set(list);
    selectedClip = list.length ? list[list.length - 1] : null;
    paintSelection();
    updateSelectionStatus();
}
function paintSelection() {
    tracks.forEach(t => t.clips.forEach(c => c.element?.classList.toggle("selected", selectedClips.has(c))));
}
function updateSelectionStatus() {
    const count = selectedClips.size;
    $("selectionInfo").textContent = count ? `${count} clip${count > 1 ? "s" : ""} selected` : "No clip selected";
}

// ───────────────────────── IMPORT ─────────────────────────
function importAudio() {
    if (!selectedTrack || selectedTrack.type !== "Audio") addTrack("Audio");
    $("audioFile").click();
}

async function importFiles(files, opts = {}) {
    files = files.filter(f => f.type.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|webm|mp4)$/i.test(f.name));
    if (!files.length) { setStatus("Không có file âm thanh hợp lệ."); return; }
    // opts.newTrack: mỗi file một track mới (thả vào vùng trống); opts.track: thả vào track có sẵn; opts.time: vị trí thả
    if (opts.track) selectTrack(opts.track);
    else if (!opts.newTrack && (!selectedTrack || selectedTrack.type !== "Audio")) addTrack("Audio");
    const context = getAudioContext();
    try { await context.resume(); } catch (_) {}
    const baseStart = opts.time !== undefined ? snapTime(opts.time) : snapTime(playPosition);
    let start = baseStart;
    let added = null;
    for (const file of files) {
        try {
            if (opts.newTrack) {
                const t = addTrack("Audio"); selectTrack(t);
                t.name = file.name.replace(/\.[^.]+$/, "").slice(0, 40); t.element.querySelector("strong").textContent = t.name;
                start = baseStart;
            }
            setStatus("Đang đọc " + file.name + "...");
            const arrayBuffer = await file.arrayBuffer();
            const sourceBytes = arrayBuffer.slice(0);
            const buffer = await decodeBuffer(context, arrayBuffer.slice(0));
            if (!buffer || !buffer.length || !buffer.duration) throw new Error("File không có dữ liệu âm thanh hợp lệ.");
            const snap = captureEditState();
            const clip = {
                id: makeId(), name: file.name, buffer, sourceBytes, assetId: makeId(),
                start, sourceOffset: 0, duration: buffer.duration, fadeIn: 0, fadeOut: 0,
                track: selectedTrack, element: null
            };
            selectedTrack.clips.push(clip);
            renderClip(clip);
            pushSnapshot(snap);
            start += buffer.duration;
            added = clip;
            setStatus("Imported " + file.name + " (" + formatTime(buffer.duration) + ")");
        } catch (error) {
            console.error(error);
            setStatus("Không thể đọc " + file.name + ": " + (error?.message || "định dạng không hỗ trợ"));
            alert("Không thể đọc file: " + file.name + "\nTrình duyệt có thể chưa hỗ trợ định dạng này. Hãy thử MP3/WAV/M4A.");
        }
    }
    if (added) { selectClip(added); afterEdit(); }
}

$("audioFile").addEventListener("change", event => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (files.length) importFiles(files);
});
document.addEventListener("dragover", event => { if (event.dataTransfer?.types?.includes("Files")) event.preventDefault(); });
function dropTargetAt(event) {
    // Thả lên lane của track Audio -> vào track đó; thả vào vùng trống bên dưới / track MIDI -> tạo track mới (như Cubase)
    const rect = timelineElement.getBoundingClientRect();
    const inTimeline = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
    const track = inTimeline ? trackAtY(event.clientY) : null;
    return { inTimeline, track: track && track.type === "Audio" ? track : null, time: inTimeline ? timeFromClientX(event.clientX) : undefined };
}
function showDropHint(event) {
    document.querySelectorAll(".lane.drop-over").forEach(l => l.classList.remove("drop-over"));
    const d = dropTargetAt(event);
    timelineElement.classList.toggle("drop-new", d.inTimeline && !d.track);
    if (d.track) d.track.lane.classList.add("drop-over");
}
function clearDropHint() { timelineElement.classList.remove("drop-new"); document.querySelectorAll(".lane.drop-over").forEach(l => l.classList.remove("drop-over")); }
document.addEventListener("dragover", showDropHint);
document.addEventListener("dragleave", event => { if (!event.relatedTarget) clearDropHint(); });
document.addEventListener("drop", event => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    const d = dropTargetAt(event);
    clearDropHint();
    const files = Array.from(event.dataTransfer.files);
    if (d.track) importFiles(files, { track: d.track, time: d.time });
    else importFiles(files, { newTrack: true, time: d.time });      // vùng trống => tự tạo track mới cho từng file
});

// ───────────────────────── WAVEFORM (chỉ vẽ phần đang nhìn thấy) ─────────────────────────
function drawWaveform(clip) {
    const canvas = clip.element?.querySelector("canvas");
    if (!canvas) return;
    const widthPx = Math.max(1, clip.duration * pixelsPerSecond);
    const clipLeft = clip.start * pixelsPerSecond;
    const viewL = timelineElement.scrollLeft - 200;
    const viewR = timelineElement.scrollLeft + timelineElement.clientWidth + 200;
    const x0 = Math.max(0, Math.floor(viewL - clipLeft));
    const x1 = Math.min(Math.ceil(widthPx), Math.ceil(viewR - clipLeft));
    if (x1 <= x0) { canvas.style.display = "none"; return; }
    canvas.style.display = "block";
    const w = x1 - x0, h = 96;
    canvas.style.left = x0 + "px";
    canvas.style.width = w + "px";
    if (canvas.width !== w) canvas.width = w;
    canvas.height = h;                       // đồng thời xoá canvas
    const ctx = canvas.getContext("2d");
    const buffer = clip.buffer;
    const sr = buffer.sampleRate;
    const spp = sr / pixelsPerSecond;        // sample trên mỗi pixel
    const nch = Math.min(2, buffer.numberOfChannels);
    const useRaw = spp < PEAK_BLOCK * 2;
    const peaksAll = useRaw ? null : getPeaks(buffer);
    const baseSample = clip.sourceOffset * sr;
    // Stereo: kênh L ở nửa trên, kênh R ở nửa dưới. Mono: chiếm toàn bộ chiều cao.
    const bandH = h / nch;
    ctx.fillStyle = lighten(clip.track.color || "#4a86c5", 0.68);
    for (let c = 0; c < nch; c++) {
        const mid = bandH * c + bandH / 2, amp = (bandH / 2 - 1) * (clip.gain ?? 1), top = bandH * c, bot = bandH * (c + 1);
        const raw = useRaw ? buffer.getChannelData(c) : null;
        const peaks = useRaw ? null : peaksAll[c];
        for (let x = 0; x < w; x++) {
            const s0 = Math.floor(baseSample + (x0 + x) * spp);
            const s1 = Math.max(s0 + 1, Math.floor(baseSample + (x0 + x + 1) * spp));
            let min = 1, max = -1;
            if (useRaw) {
                const end = Math.min(s1, buffer.length);
                for (let i = Math.max(0, s0); i < end; i++) { const v = raw[i]; if (v < min) min = v; if (v > max) max = v; }
            } else {
                const b0 = Math.max(0, Math.floor(s0 / PEAK_BLOCK));
                const b1 = Math.min(peaks.length / 2, Math.ceil(s1 / PEAK_BLOCK));
                for (let b = b0; b < b1; b++) {
                    if (peaks[b * 2] < min) min = peaks[b * 2];
                    if (peaks[b * 2 + 1] > max) max = peaks[b * 2 + 1];
                }
            }
            if (min > max) continue;
            const y1 = Math.max(top, mid - max * amp), y2 = Math.min(bot, mid - min * amp);
            ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
        }
    }
    if (nch === 2) {                          // đường phân cách giữa hai kênh
        ctx.fillStyle = "rgba(255,255,255,.28)";
        ctx.fillRect(0, bandH - 0.5, w, 1);
    }
}
let waveRedrawPending = false;
function redrawAllWaveforms() {
    if (waveRedrawPending) return;
    waveRedrawPending = true;
    requestAnimationFrame(() => {
        waveRedrawPending = false;
        tracks.forEach(t => t.clips.forEach(drawWaveform));
    });
}

// ───────────────────────── CLIPS ─────────────────────────
function renderClip(clip) {
    const element = document.createElement("div");
    element.className = "audio-clip";
    element.style.setProperty("--tc", clip.track.color || "#4a86c5");
    const title = document.createElement("div"); title.className = "clip-title"; title.textContent = clip.name;
    const canvas = document.createElement("canvas"); canvas.className = "waveform";
    const leftHandle = document.createElement("div"); leftHandle.className = "trim-handle trim-left";
    const rightHandle = document.createElement("div"); rightHandle.className = "trim-handle trim-right";
    const fadeInShape = document.createElement("div"); fadeInShape.className = "fade-handle fade-in-handle";
    const fadeOutShape = document.createElement("div"); fadeOutShape.className = "fade-handle fade-out-handle";
    const fadeInKnob = document.createElement("div"); fadeInKnob.className = "fade-knob fade-in-knob"; fadeInKnob.title = "Kéo để chỉnh Fade In";
    const fadeOutKnob = document.createElement("div"); fadeOutKnob.className = "fade-knob fade-out-knob"; fadeOutKnob.title = "Kéo để chỉnh Fade Out";
    element.append(canvas, title, fadeInShape, fadeOutShape, leftHandle, rightHandle, fadeInKnob, fadeOutKnob);
    clip.track.lane.appendChild(element);
    clip.element = element;

    element.addEventListener("pointerdown", event => {
        if (event.button !== 0 || pinch || touchPoints.size > 1) return;
        if (activeTool === "range") return;       // để lane xử lý kéo vùng chọn
        event.stopPropagation();

        if (activeTool === "split") {
            const t = timeFromClientX(event.clientX);
            let at = snapTime(t);
            if (at <= clip.start + SPLIT_EPS || at >= clip.start + clip.duration - SPLIT_EPS) at = t;
            const snap = captureEditState();
            const right = splitClipAt(clip, at);
            if (right) { pushSnapshot(snap); setSelection([right]); afterEdit(); setStatus("Split at " + formatTime(at)); }
            return;
        }
        if (activeTool === "erase") {
            setSelection([clip]); deleteClip();
            return;
        }
        if (activeTool === "mute") {
            const snap = captureEditState();
            clip.muted = !clip.muted;
            pushSnapshot(snap);
            element.classList.toggle("clip-muted", clip.muted);
            afterEdit();
            setStatus(clip.name + (clip.muted ? " muted" : " unmuted"));
            return;
        }

        const additive = event.ctrlKey || event.metaKey || event.shiftKey;
        if (additive || !selectedClips.has(clip)) selectClip(clip, additive);
        if (!selectedClips.has(clip)) return;     // vừa bỏ chọn bằng Ctrl+click

        const cls = event.target.classList;
        const mode = cls.contains("trim-left") ? "left" : cls.contains("trim-right") ? "right"
            : cls.contains("fade-in-knob") ? "fadeIn" : cls.contains("fade-out-knob") ? "fadeOut" : "move";
        dragState = {
            clip, mode, startX: event.clientX, startY: event.clientY, pushed: false, snapshot: captureEditState(),
            originalStart: clip.start, originalOffset: clip.sourceOffset, originalDuration: clip.duration,
            originalFadeIn: clip.fadeIn || 0, originalFadeOut: clip.fadeOut || 0,
            originals: [...selectedClips].map(item => ({ item, start: item.start, track: item.track })),
            seekAt: mode === "move" && event.pointerType !== "pen" ? timeFromClientX(event.clientX) : null
        };
    });

    updateClipDisplay(clip);
}


// Kéo clip: lắng nghe ở cấp window để không mất pointer khi clip đổi track
function onDragMove(event) {
    const state = dragState;
    if (!state || pinch) return;
    const clip = state.clip;
        if (!state.pushed) {
            if (Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < 3) return;   // chưa kéo thật sự
            pushSnapshot(state.snapshot); state.pushed = true;
        }
        const delta = (event.clientX - state.startX) / pixelsPerSecond;

        if (state.mode === "fadeIn") {
            clip.fadeIn = Math.max(0, Math.min(clip.duration - (clip.fadeOut || 0), state.originalFadeIn + delta));
        } else if (state.mode === "fadeOut") {
            clip.fadeOut = Math.max(0, Math.min(clip.duration - (clip.fadeIn || 0), state.originalFadeOut - delta));
        } else if (state.mode === "move") {
            const nextStart = Math.max(0, snapTime(state.originalStart + delta));
            let shift = nextStart - state.originalStart;
            const minStart = Math.min(...state.originals.map(o => o.start));
            if (minStart + shift < 0) shift = -minStart;
            // Kéo dọc để chuyển sang track khác
            let target = trackAtY(event.clientY);
            if (!target && tracks.length) {                 // kéo clip xuống dưới track cuối => tạo track mới
                const lastLane = tracks[tracks.length - 1].lane.getBoundingClientRect();
                if (event.clientY > lastLane.bottom + 8 && event.clientY < timelineElement.getBoundingClientRect().bottom && state.originals.length === 1 && !state.createdTracks?.length) {
                    const nt = addTrack("Audio"); state.createdTracks = (state.createdTracks || []).concat(nt);
                    target = nt;
                }
            }
            const trackDelta = target ? tracks.indexOf(target) - tracks.indexOf(state.originals.find(o => o.item === clip).track) : 0;
            state.originals.forEach(({ item, start, track }) => {
                item.start = start + shift;
                const dest = tracks[Math.max(0, Math.min(tracks.length - 1, tracks.indexOf(track) + trackDelta))];
                if (dest && dest !== item.track && dest.type === "Audio") {
                    item.track.clips = item.track.clips.filter(c => c !== item);
                    item.track = dest; dest.clips.push(item); dest.lane.appendChild(item.element);
                    item.element.style.setProperty("--tc", dest.color);
                }
                updateClipDisplay(item);
            });
            return;
        } else if (state.mode === "left") {
            const minStart = Math.max(0, state.originalStart - state.originalOffset);   // không vượt đầu file gốc
            const maxStart = state.originalStart + state.originalDuration - MIN_CLIP_DURATION;
            const newStart = Math.min(maxStart, Math.max(minStart, snapTime(state.originalStart + delta)));
            const change = newStart - state.originalStart;
            clip.start = newStart;
            clip.sourceOffset = state.originalOffset + change;
            clip.duration = state.originalDuration - change;
        } else if (state.mode === "right") {
            const maxDuration = clip.buffer.duration - state.originalOffset;
            let end = snapTime(state.originalStart + state.originalDuration + delta);
            clip.duration = Math.max(MIN_CLIP_DURATION, Math.min(maxDuration, end - state.originalStart));
        }
        clampFades(clip);
        updateClipDisplay(clip);
}
function onDragEnd() {
    if (!dragState) return;
    const changed = dragState.pushed, seekAt = dragState.seekAt;
    dragState = null;
    if (changed) { afterEdit(); setStatus("Clip Edited"); }
    else if (isPlaying && seekAt != null) seekTo(snapTime(seekAt));   // bấm (không kéo) lên clip lúc đang phát => phát tiếp từ chỗ bấm
}
window.addEventListener("pointermove", onDragMove);
window.addEventListener("pointerup", onDragEnd);
window.addEventListener("pointercancel", onDragEnd);

function trackAtY(clientY) {
    for (const t of tracks) { const r = t.lane.getBoundingClientRect(); if (clientY >= r.top && clientY < r.bottom) return t; }
    return null;
}
function clampFades(clip) {
    clip.fadeIn = Math.max(0, Math.min(clip.duration, clip.fadeIn || 0));
    clip.fadeOut = Math.max(0, Math.min(clip.duration - clip.fadeIn, clip.fadeOut || 0));
}

function clipLabel(clip) {
    const g = clip.gain ?? 1;
    return clip.name + (Math.abs(g - 1) > 0.001 ? "   " + (g > 0 ? (gainToDb(g) >= 0 ? "+" : "") + gainToDb(g).toFixed(1) : "-∞") + " dB" : "");
}
function updateClipDisplay(clip) {
    if (!clip.element) return;
    const el = clip.element;
    const ttl = el.querySelector(".clip-title"); if (ttl) ttl.textContent = clipLabel(clip);
    el.classList.toggle("clip-muted", !!clip.muted);
    el.style.left = (clip.start * pixelsPerSecond) + "px";
    el.style.width = Math.max(12, clip.duration * pixelsPerSecond) + "px";
    const fi = Math.max(0, (clip.fadeIn || 0) * pixelsPerSecond);
    const fo = Math.max(0, (clip.fadeOut || 0) * pixelsPerSecond);
    el.querySelector(".fade-in-handle").style.width = fi + "px";
    el.querySelector(".fade-out-handle").style.width = fo + "px";
    el.querySelector(".fade-in-knob").style.left = fi + "px";
    el.querySelector(".fade-out-knob").style.right = fo + "px";
    drawWaveform(clip);
}

// ───────────────────────── EDIT OPERATIONS ─────────────────────────
// Cắt một clip tại thời điểm tuyệt đối `time`. Trả về clip bên phải (hoặc null). Không tự ghi Undo.
function splitClipAt(clip, time) {
    const offset = time - clip.start;
    if (offset <= SPLIT_EPS || offset >= clip.duration - SPLIT_EPS) return null;
    const right = {
        id: makeId(), name: clip.name, buffer: clip.buffer, sourceBytes: clip.sourceBytes,
        assetId: clip.assetId, start: time, sourceOffset: clip.sourceOffset + offset,
        duration: clip.duration - offset, fadeIn: 0, fadeOut: clip.fadeOut || 0, muted: !!clip.muted, gain: clip.gain ?? 1,
        track: clip.track, element: null
    };
    clip.duration = offset; clip.fadeOut = 0;
    clampFades(clip); clampFades(right);
    clip.track.clips.push(right);
    updateClipDisplay(clip); renderClip(right);
    return right;
}
function allClips() { return tracks.flatMap(t => t.clips); }
function splitAllAt(time, scope) {
    const rights = [];
    (scope || allClips()).forEach(clip => {
        const r = splitClipAt(clip, time);
        if (r) rights.push(r);
    });
    return rights;
}

// Cắt tại Playhead: clip đang chọn, hoặc (nếu không chọn gì) mọi clip đang nằm dưới Playhead.
function cutAtPlayhead() {
    const t = playPosition;
    const scope = selectedClips.size ? [...selectedClips] : allClips();
    const hit = scope.filter(c => t > c.start + SPLIT_EPS && t < c.start + c.duration - SPLIT_EPS);
    if (!hit.length) { setStatus("Playhead phải nằm bên trong clip cần cắt (bấm lên ruler hoặc vùng trống để đặt Playhead)."); return; }
    const snap = captureEditState();
    const rights = splitAllAt(t, hit);
    pushSnapshot(snap);
    setSelection(rights);
    afterEdit();
    setStatus("Đã cắt " + rights.length + " clip tại " + formatTime(t));
}

function duplicateClip() {
    if (!selectedClips.size) { setStatus("Hãy chọn một hoặc nhiều clip."); return; }
    const originals = [...selectedClips];
    const snap = captureEditState();
    const copies = originals.map(o => {
        const copy = {
            id: makeId(), name: o.name, buffer: o.buffer, sourceBytes: o.sourceBytes, assetId: o.assetId,
            start: o.start + o.duration, sourceOffset: o.sourceOffset, duration: o.duration,
            fadeIn: o.fadeIn || 0, fadeOut: o.fadeOut || 0, muted: !!o.muted, gain: o.gain ?? 1, track: o.track, element: null
        };
        o.track.clips.push(copy); renderClip(copy);
        return copy;
    });
    pushSnapshot(snap);
    setSelection(copies);
    afterEdit();
    setStatus(copies.length + " clip duplicated");
}

// ───────────────────────── BOUNCE SELECTION ─────────────────────────
// Render clip (hoặc vùng Range) thành một clip audio mới, thay thế các clip gốc (đã gồm fade, gain, mute).
async function bounceSelection() {
    let groups = new Map(), rs = null, re = null;
    if (hasRange() && selectedClips.size === 0) {
        rs = rangeSelection.start; re = rangeSelection.end;
        const snap0 = captureEditState();
        const n = splitAllAt(rs).length + splitAllAt(re).length;
        if (n) pushSnapshot(snap0);
        allClips().forEach(c => { if (c.start >= rs - SPLIT_EPS && c.start + c.duration <= re + SPLIT_EPS) { if (!groups.has(c.track)) groups.set(c.track, []); groups.get(c.track).push(c); } });
    } else {
        [...selectedClips].forEach(c => { if (!groups.has(c.track)) groups.set(c.track, []); groups.get(c.track).push(c); });
    }
    if (!groups.size) { setStatus("Chọn clip (hoặc kéo vùng bằng Range tool) rồi Bounce."); return; }
    const snap = captureEditState();
    setStatus("Đang bounce...");
    const created = [];
    try {
        for (const [track, clips] of groups) {
            const start = rs !== null ? rs : Math.min(...clips.map(c => c.start));
            const end = rs !== null ? re : Math.max(...clips.map(c => c.start + c.duration));
            const rate = Math.max(44100, Math.min(96000, clips[0].buffer.sampleRate));
            const off = new OfflineAudioContext(2, Math.max(1, Math.ceil((end - start) * rate)), rate);
            clips.filter(c => !c.muted).forEach(c => scheduleClip(off, c, off.destination, c.start - start, 0));
            const buffer = await off.startRendering();
            const bytes = await encodeWav(buffer, 24).arrayBuffer();
            const clip = {
                id: makeId(), name: (clips[0].name.replace(/\s*\(bounced\)$/, "")) + " (bounced)", buffer, sourceBytes: bytes, assetId: makeId(),
                start, sourceOffset: 0, duration: buffer.duration, fadeIn: 0, fadeOut: 0, muted: false, gain: 1, track, element: null
            };
            clips.forEach(c => c.element?.remove());
            track.clips = track.clips.filter(c => !clips.includes(c));
            track.clips.push(clip); renderClip(clip); created.push(clip);
        }
    } catch (error) {
        console.error(error); setStatus("Bounce lỗi: " + (error?.message || error)); restoreEditState(snap); return;
    }
    pushSnapshot(snap);
    setSelection(created); afterEdit();
    setStatus("Bounce Selection xong: " + created.length + " clip mới");
}
$("bounceButton").addEventListener("click", bounceSelection);

// Clip Gain (như Volume handle của Cubase) + Normalize clip
function setClipGain(clips, fn, label) {
    if (!clips.length) return;
    const snap = captureEditState();
    clips.forEach(c => { c.gain = Math.max(0, Math.min(8, fn(c))); updateClipDisplay(c); drawWaveform(c); });
    pushSnapshot(snap); afterEdit(); setStatus(label);
}
const adjustGain = db => setClipGain([...selectedClips], c => (c.gain ?? 1) * Math.pow(10, db / 20), "Clip Gain " + (db > 0 ? "+" : "") + db + " dB");
const resetGain = () => setClipGain([...selectedClips], () => 1, "Clip Gain về 0 dB");
function normalizeClips() {
    const clips = [...selectedClips]; if (!clips.length) return;
    setClipGain(clips, c => {
        const sr = c.buffer.sampleRate, a = Math.floor(c.sourceOffset * sr), b = Math.min(c.buffer.length, Math.floor((c.sourceOffset + c.duration) * sr));
        let peak = 0;
        for (let ch = 0; ch < c.buffer.numberOfChannels; ch++) { const d = c.buffer.getChannelData(ch); for (let i = a; i < b; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; } }
        return peak > 0 ? Math.pow(10, -1 / 20) / peak : 1;
    }, "Normalize clip về -1 dBFS");
}
function deleteClip() {
    if (!selectedClips.size) { setStatus("Chưa chọn clip nào để xoá."); return; }
    const snap = captureEditState();
    [...selectedClips].forEach(clip => {
        clip.element?.remove();
        clip.track.clips = clip.track.clips.filter(item => item !== clip);
    });
    pushSnapshot(snap);
    setSelection([]);
    afterEdit();
    setStatus("Đã xoá clip đã chọn");
}

function copyClips() {
    if (!selectedClips.size) return;
    const list = [...selectedClips];
    const t0 = Math.min(...list.map(c => c.start));
    clipboard = list.map(c => ({ src: c, offset: c.start - t0 }));
    setStatus(list.length + " clip copied");
}
function pasteClips() {
    if (!clipboard.length) { setStatus("Chưa copy clip nào (Ctrl+C)."); return; }
    const dest = selectedTrack && selectedTrack.type === "Audio" ? selectedTrack : tracks.find(t => t.type === "Audio");
    const snap = captureEditState();
    const made = clipboard.map(({ src, offset }) => {
        const c = { id: makeId(), name: src.name, buffer: src.buffer, sourceBytes: src.sourceBytes, assetId: src.assetId,
            start: playPosition + offset, sourceOffset: src.sourceOffset, duration: src.duration,
            fadeIn: src.fadeIn || 0, fadeOut: src.fadeOut || 0, muted: !!src.muted, gain: src.gain ?? 1, track: dest, element: null };
        dest.clips.push(c); renderClip(c); return c;
    });
    pushSnapshot(snap); setSelection(made); afterEdit();
    setStatus(made.length + " clip pasted tại " + formatTime(playPosition));
}

// Range tools
function splitRange() {
    if (!hasRange()) { setStatus("Dùng Range tool (phím 2) kéo trên timeline để chọn vùng."); return; }
    const snap = captureEditState();
    const { start, end } = rangeSelection;
    const n = splitAllAt(start).length + splitAllAt(end).length;
    if (!n) { setStatus("Hai mép vùng chọn không cắt qua clip nào."); return; }
    pushSnapshot(snap); afterEdit();
    setStatus("Đã cắt tại hai mép vùng chọn");
}
// ripple = true: xoá đoạn rồi dồn phần phía sau lên; false: xoá và chừa khoảng trống
function deleteRange(ripple) {
    if (!hasRange()) { setStatus("Dùng Range tool (phím 2) kéo trên timeline để chọn đoạn cần xoá."); return; }
    const { start: a, end: b } = rangeSelection;
    const snap = captureEditState();
    splitAllAt(a); splitAllAt(b);
    const EPS = 1e-6;
    let removed = 0;
    tracks.forEach(track => {
        track.clips = track.clips.filter(c => {
            const inside = c.start >= a - EPS && c.start + c.duration <= b + EPS;
            if (inside) { c.element?.remove(); removed++; }
            return !inside;
        });
    });
    if (ripple) {
        const gap = b - a;
        allClips().forEach(c => { if (c.start >= b - EPS) { c.start = Math.max(0, c.start - gap); updateClipDisplay(c); } });
    }
    pushSnapshot(snap);
    setSelection([]);
    clearRange();
    playPosition = a; updatePlayhead(); updateTransport();
    afterEdit();
    setStatus((ripple ? "Đã xoá và dồn đoạn " : "Đã xoá đoạn ") + formatTime(a) + " – " + formatTime(b) + " (" + removed + " clip)");
}

// Fade
function setSelectedFade(prop) {
    if (!selectedClips.size) { setStatus("Hãy chọn clip để thêm fade."); return; }
    const snap = captureEditState();
    selectedClips.forEach(c => {
        const other = prop === "fadeIn" ? "fadeOut" : "fadeIn";
        if ((c[prop] || 0) > 0) c[prop] = 0;                                   // bấm lần nữa = bỏ fade
        else c[prop] = Math.max(0, Math.min(0.8, c.duration - (c[other] || 0)));
        clampFades(c); updateClipDisplay(c);
    });
    pushSnapshot(snap); afterEdit();
    setStatus(prop === "fadeIn" ? "Fade In" : "Fade Out");
}
function crossfadeSelected() {
    const list = [...selectedClips];
    if (list.length !== 2 || list[0].track !== list[1].track) { setStatus("Crossfade: chọn đúng 2 clip trên cùng một track (Ctrl/Shift + click)."); return; }
    list.sort((x, y) => x.start - y.start);
    const [a, b] = list;
    const overlap = a.start + a.duration - b.start;
    if (overlap <= SPLIT_EPS || b.start + b.duration <= a.start + a.duration) {
        setStatus("Crossfade cần hai clip chồng lấn: kéo clip sau đè lên đuôi clip trước."); return;
    }
    const snap = captureEditState();
    a.fadeOut = overlap; b.fadeIn = overlap;
    clampFades(a); clampFades(b); updateClipDisplay(a); updateClipDisplay(b);
    pushSnapshot(snap); afterEdit();
    setStatus("Crossfade " + overlap.toFixed(2) + "s");
}

// Gọi sau mọi thay đổi: cập nhật độ rộng timeline và đồng bộ lại phát nhạc đang chạy.
function afterEdit() {
    updateTimelineWidth();
    syncLocators();
    if (isPlaying) restartPlayback();
}

// ───────────────────────── RANGE SELECTION ─────────────────────────
function hasRange() { return rangeSelection && rangeSelection.end - rangeSelection.start >= 0.01; }
function drawRangeOverlays() {
    document.querySelectorAll(".range-selection").forEach(el => el.remove());
    if (!rangeSelection) return;
    tracks.forEach(track => {
        const overlay = document.createElement("div");
        overlay.className = "range-selection";
        overlay.style.left = (rangeSelection.start * pixelsPerSecond) + "px";
        overlay.style.width = Math.max(1, (rangeSelection.end - rangeSelection.start) * pixelsPerSecond) + "px";
        track.lane.appendChild(overlay);
    });
}
function setRangeSelection(start, end) {
    rangeSelection = { start: Math.max(0, start), end: Math.max(start, end) };
    drawRangeOverlays();
    setStatus("Range: " + formatTime(rangeSelection.start) + " – " + formatTime(rangeSelection.end) +
        "  (" + (rangeSelection.end - rangeSelection.start).toFixed(2) + "s)");
}
function clearRange() { rangeSelection = null; drawRangeOverlays(); }
function startRangeDrag(event, lane, track) {
    event.preventDefault();
    selectTrack(track);
    const t0 = snapTime(timeFromClientX(event.clientX));
    clearRange();
    lane.setPointerCapture(event.pointerId);
    const move = e => {
        const t = snapTime(timeFromClientX(e.clientX));
        setRangeSelection(Math.min(t0, t), Math.max(t0, t));
    };
    const done = () => {
        lane.removeEventListener("pointermove", move);
        lane.removeEventListener("pointerup", done);
        lane.removeEventListener("pointercancel", done);
        if (!hasRange()) clearRange();
    };
    lane.addEventListener("pointermove", move);
    lane.addEventListener("pointerup", done);
    lane.addEventListener("pointercancel", done);
}

// ───────────────────────── PLAYBACK ─────────────────────────
function killFx(fx) {
    if (!fx) return;
    try { fx.port && fx.port.postMessage("kill"); } catch (_) {}
    try { fx.disconnect(); } catch (_) {}
}
function disposeTrackNodes(n) {
    try {
        n.gain.disconnect(); n.filters?.forEach(f => f.disconnect()); n.sends?.forEach(x => x.g.disconnect());
        n.insertIO?.forEach(io => { try { io.in.disconnect(); io.out.disconnect(); } catch (_) {} killFx(io.fx); io.fx = null; });
        n.panner.disconnect(); n.analyser?.disconnect();
    } catch (_) {}
}
function stopSources() {
    if (seekTimer) { clearTimeout(seekTimer); seekTimer = null; } seekPending = null;
    activeSources.forEach(item => {
        try { item.source.onended = null; item.source.stop(); } catch (_) {}
        try { item.source.disconnect(); item.gain.disconnect(); } catch (_) {}
    });
    activeSources = [];
    trackNodes.forEach(disposeTrackNodes);
    trackNodes = new Map();
}
// Nhảy vị trí khi đang phát: chỉ thay nguồn clip, GIỮ chuỗi track/insert (không tạo lại plugin)
function fadeOutSources(list) {
    const ctx = getAudioContext(), t = ctx.currentTime;
    list.forEach(item => {
        try { item.source.onended = null; } catch (_) {}
        try { const g = item.gain.gain; g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(0, t + 0.008); } catch (_) {}
        try { item.source.stop(t + 0.012); } catch (_) {}
    });
    setTimeout(() => list.forEach(item => { try { item.source.disconnect(); item.gain.disconnect(); } catch (_) {} }), 120);
}
function rescheduleSources(pos) {
    const ctx = getAudioContext();
    fadeOutSources(activeSources); activeSources = [];
    trackNodes.forEach((n, tr) => { if (!tracks.includes(tr)) { disposeTrackNodes(n); trackNodes.delete(tr); } });
    tracks.forEach(track => { if (!trackNodes.has(track)) trackNodes.set(track, makeTrackNodes(ctx, masterGainNode, track, trackAudible(track))); });
    trackNodes.forEach(n => n.insertIO?.forEach(io => { try { io.fx?.port?.postMessage("reset"); } catch (_) {} }));
    const now = ctx.currentTime + 0.025, mL = maxFxLatency(tracks, ctx.sampleRate);
    for (const clip of allClips()) {
        if (!clip.buffer || clip.muted || clip.start + clip.duration <= pos + 0.001) continue;
        const nodes = trackNodes.get(clip.track); if (!nodes) continue;
        const item = scheduleClip(ctx, clip, nodes.gain, now + Math.max(0, clip.start - pos) + (mL - fxLatencySec(clip.track, ctx.sampleRate)), Math.max(0, pos - clip.start));
        if (item) activeSources.push(item);
    }
    playPosition = pos; playbackStartPosition = pos; playbackStartTime = now + mL;
}

// ───────────────────────── CHANNEL EQ (4 band) ─────────────────────────
const EQ_COLORS = ["#e5533d", "#f0a030", "#4fc36a", "#4b9be8"];
const EQ_PRESETS = {
    "Flat": [[0, 100, .7], [0, 500, 1], [0, 2500, 1], [0, 8000, .7]],
    "Low Cut (bớt ù)": [[-18, 90, .7], [0, 500, 1], [0, 2500, 1], [0, 8000, .7]],
    "Bass Boost": [[6, 90, .7], [2, 250, 1], [0, 2500, 1], [0, 8000, .7]],
    "Vocal rõ": [[-6, 100, .7], [-2, 400, 1.2], [3, 3000, 1], [2, 10000, .7]],
    "Sáng (Air)": [[0, 100, .7], [0, 500, 1], [1, 4000, 1], [5, 10000, .7]],
    "Telephone": [[-18, 400, .7], [4, 1200, 2], [3, 2500, 2], [-18, 4000, .7]]
};
const makeEq = () => ({ on: false, bands: [["lowshelf", 100, .7], ["peaking", 500, 1], ["peaking", 2500, 1], ["highshelf", 8000, .7]].map(([type, f, q]) => ({ type, f, g: 0, q })) });
const eqActive = track => !!(track.eq && track.eq.on && track.eq.bands.some(b => Math.abs(b.g) > 0.05));
function applyEq(filters, track, when, smooth) {
    const eq = track.eq || makeEq();
    filters.forEach((flt, i) => {
        const b = eq.bands[i];
        const set = (param, v) => smooth ? param.setTargetAtTime(v, when, 0.02) : (param.value = v);
        set(flt.frequency, b.f); set(flt.Q, b.q); set(flt.gain, eq.on ? b.g : 0);
    });
}
// ───────────────────────── SENDS (slot kiểu Cubase) ─────────────────────────
// Danh sách bus đích. Hiện chỉ có Delay; Reverb sẽ được thêm sau bằng cách đăng ký thêm vào SEND_DESTS.
const SEND_SLOTS = 4;
const SEND_DESTS = {
    delay: {
        label: "FX · Delay",
        build(ctx, destination) {
            const input = ctx.createGain(), delay = ctx.createDelay(2), fb = ctx.createGain(), lp = ctx.createBiquadFilter(), ret = ctx.createGain();
            delay.delayTime.value = 0.375; fb.gain.value = 0.38; lp.type = "lowpass"; lp.frequency.value = 3800; ret.gain.value = 0.8;
            input.connect(delay); delay.connect(lp); lp.connect(fb); fb.connect(delay); lp.connect(ret); ret.connect(destination);
            return input;
        }
    }
};
const fxBuses = new WeakMap();
function getFxBus(ctx, destination) {
    if (fxBuses.has(ctx)) return fxBuses.get(ctx);
    const bus = {};
    Object.keys(SEND_DESTS).forEach(k => { bus[k] = SEND_DESTS[k].build(ctx, destination); });
    fxBuses.set(ctx, bus);
    return bus;
}
const sendGain = v => Math.pow(Math.max(0, Math.min(1, v || 0)), 2);
const makeSendSlots = () => Array.from({ length: SEND_SLOTS }, () => ({ dest: "", level: 0, on: true }));
const slotLevel = (track, slot, key) => (track.sendsOn !== false && slot.on && slot.dest === key) ? sendGain(slot.level) : 0;
const hasSends = track => track.sendsOn !== false && (track.sendSlots || []).some(sl => sl.on && sl.dest && sl.level > 0.001);

// ───────────────────────── INSERT PLUGINS (VST-style) ─────────────────────────
const INSERT_SLOTS = 4;
const PITCH_WORKLET = `
class PitchShifter extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [
    { name: "semitones", defaultValue: 0, minValue: -48, maxValue: 48, automationRate: "k-rate" },
    { name: "mix", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" } ]; }
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.N = o.N || 2048; this.osamp = o.osamp || 8; this.trans = o.trans || 0;
    this.step = this.N / this.osamp; this.lat = this.N - this.step;
    const N = this.N;
    this.win = new Float32Array(N); for (let k = 0; k < N; k++) this.win[k] = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / N);
    this.ch = []; this.dead = false;
    this.port.onmessage = e => { if (e.data === "reset") this.ch = []; else if (e.data === "kill") { this.dead = true; this.ch = []; } };
    this.fft = new Float64Array(2 * N);
    this.dryLen = this.lat + 128 + 8;
  }
  mkch() {
    const N = this.N, h = N / 2 + 1;
    return { inF: new Float32Array(N), outF: new Float32Array(N), rover: this.lat,
             lastP: new Float64Array(h), prevM: new Float64Array(h), synP: new Float64Array(h), nP: new Float64Array(h),
             aM: new Float64Array(h), aP: new Float64Array(h), aT: new Float64Array(h), sM: new Float64Array(h), pk: new Int32Array(h),
             acc: new Float32Array(2 * N), dry: new Float32Array(this.dryLen), dp: 0, frames: 0, cool: 0 };
  }
  transform(a, n, sign) {
    for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
      if (i < j) { let t = a[2*i]; a[2*i] = a[2*j]; a[2*j] = t; t = a[2*i+1]; a[2*i+1] = a[2*j+1]; a[2*j+1] = t; } }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = sign * 2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) { let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const u = 2 * (i + k), v = 2 * (i + k + len / 2);
          const tr = a[v] * cr - a[v+1] * ci, ti = a[v] * ci + a[v+1] * cr;
          a[v] = a[u] - tr; a[v+1] = a[u+1] - ti; a[u] += tr; a[u+1] += ti;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } } }
  }
  // Phase vocoder + khoá pha theo đỉnh phổ (identity phase locking, Laroche & Dolson) + reset pha khi có transient
  frame(c, ratio) {
    const N = this.N, h = N / 2, H = h, osamp = this.osamp, step = this.step, f = this.fft, win = this.win;
    const TWO = 2 * Math.PI, expct = TWO * step / N;
    const M = c.aM, P = c.aP, T = c.aT, sM = c.sM, nP = c.nP, synP = c.synP, pk = c.pk;
    for (let k = 0; k < N; k++) { const j = (k + H) % N; f[2*j] = c.inF[k] * win[k]; f[2*j+1] = 0; }   // pha tham chiếu tại TÂM cửa sổ
    this.transform(f, N, -1);
    let tot = 0, flux = 0, mx = 0;
    for (let k = 0; k <= h; k++) {
      const re = f[2*k], im = f[2*k+1];
      const m = 2 * Math.sqrt(re*re + im*im), ph = Math.atan2(im, re);
      let d = ph - c.lastP[k] - k * expct; c.lastP[k] = ph;
      d -= TWO * Math.round(d / TWO);
      M[k] = m; P[k] = ph; T[k] = k + osamp * d / TWO;
      tot += m; if (m > mx) mx = m;
      const dm = m - c.prevM[k]; if (dm > 0) flux += dm; c.prevM[k] = m;
    }
    c.frames++;
    let trans = false;
    if (c.cool > 0) c.cool--;
    if (this.trans > 0 && c.frames > 3 && c.cool === 0 && tot > 1e-6 && flux / tot > this.trans) { trans = true; c.cool = osamp; }
    // tìm đỉnh phổ
    const thr = mx * 1e-4; let np = 0;
    for (let k = 1; k < h; k++) {
      const m = M[k];
      if (m > thr && m > M[k-1] && m >= M[k+1] && (k < 2 || m > M[k-2]) && (k > h - 2 || m >= M[k+2])) pk[np++] = k;
    }
    sM.fill(0);
    let lo = 0;
    for (let i = 0; i < np; i++) {
      const p = pk[i]; let hi;
      if (i === np - 1) hi = h; else { let v = p + 1, mn = M[v]; for (let k = p + 1; k < pk[i+1]; k++) if (M[k] < mn) { mn = M[k]; v = k; } hi = v; }
      const tf = T[p] * ratio, q = Math.round(tf), D = q - p;
      if (q >= 0 && q <= h) {
        let base = trans ? P[p] : synP[q] + expct * tf;
        base -= TWO * Math.round(base / TWO);
        for (let k = lo; k <= hi; k++) {
          const kk = k + D; if (kk < 0 || kk > h) continue;
          if (M[k] > sM[kk]) { sM[kk] = M[k]; let ph = base + (P[k] - P[p]); ph -= TWO * Math.round(ph / TWO); nP[kk] = ph; }
        }
      }
      lo = hi + 1;
    }
    for (let k = 0; k <= h; k++) {
      if (sM[k] > 0) synP[k] = nP[k];
      f[2*k] = sM[k] * Math.cos(synP[k]); f[2*k+1] = sM[k] * Math.sin(synP[k]);
    }
    for (let k = N + 2; k < 2 * N; k++) f[k] = 0;
    this.transform(f, N, 1);
    for (let k = 0; k < N; k++) c.acc[k] += 2 * win[k] * f[2 * ((k + H) % N)] / (h * osamp * 1.5);
    for (let k = 0; k < step; k++) c.outF[k] = c.acc[k];
    c.acc.copyWithin(0, step, step + N); c.acc.fill(0, N);
    c.inF.copyWithin(0, step, step + this.lat);
  }
  process(inputs, outputs, params) {
    if (this.dead) return false;
    const input = inputs[0], output = outputs[0];
    const st = params.semitones[0], mix = params.mix[0], ratio = Math.pow(2, st / 12), neutral = Math.abs(st) < 0.0005;
    for (let ch = 0; ch < output.length; ch++) {
      const inp = input[ch] || input[0], out = output[ch];
      if (!this.ch[ch]) this.ch[ch] = this.mkch();
      const c = this.ch[ch];
      for (let i = 0; i < 128; i++) {
        const x = inp ? inp[i] : 0;
        c.dry[c.dp] = x;
        const dryDelayed = c.dry[(c.dp - this.lat + this.dryLen) % this.dryLen];
        c.dp = (c.dp + 1) % this.dryLen;
        c.inF[c.rover] = x;
        const wet = c.outF[c.rover - this.lat];
        c.rover++;
        if (c.rover >= this.N) { c.rover = this.lat; this.frame(c, ratio); }
        out[i] = dryDelayed * (1 - mix) + (neutral ? dryDelayed : wet) * mix;
      }
    }
    return true;
  }
}
registerProcessor("pitch-shifter", PitchShifter);
`;
// ───────────────────────── HALL REVERB: bộ xử lý chạy trong AudioWorklet ─────────────────────────
// (viết như một hàm thường để kiểm tra cú pháp được; được chuyển thành chuỗi và nạp vào worklet)
function __hallReverbWorklet() {
    const NL = 8;
    const DEF = { predelay: 25, time: 3.5706, outFreq: 6000, diffusion: 75, hiCut: 4750, bassRT: 1.75, width: 100, early: -2.5, mix: 100,
        eF: { type: "lp1", level: 0, freq: 6500, shelf: 0 }, lF: { type: "lp1", level: -4.5, freq: 6000, shelf: 0 } };
    const FTYPES = { lp1: 0, lp2: 1, hp1: 2, hp2: 3 };
    const npow2 = n => { let v = 1; while (v < n) v <<= 1; return v; };
    class HallReverb extends AudioWorkletProcessor {
        constructor(options) {
            super();
            const sr = this.sr = sampleRate, k = sr / 48000;
            this.pm = npow2(Math.ceil(sr * 0.75)) - 1;
            this.pl = new Float32Array(this.pm + 1); this.pr = new Float32Array(this.pm + 1); this.pw = 0;
            const tL = [[.0071, .8], [.0113, -.65], [.0179, .6], [.0251, -.5], [.0337, .45], [.0421, -.4], [.0529, .33], [.0643, -.28], [.0761, .22], [.0889, -.18]];
            const tR = [[.0089, .8], [.0137, -.62], [.0211, .55], [.0283, -.5], [.0373, .42], [.0467, -.37], [.0577, .3], [.0691, -.26], [.0811, .2], [.0953, -.16]];
            this.nT = tL.length;
            this.tLt = Int32Array.from(tL, t => Math.round(t[0] * sr)); this.tLg = Float32Array.from(tL, t => t[1] * 0.33);
            this.tRt = Int32Array.from(tR, t => Math.round(t[0] * sr)); this.tRg = Float32Array.from(tR, t => t[1] * 0.33);
            this.lateOff = Math.round(0.018 * sr);
            const mkAP = lens => lens.map(n => ({ n: Math.max(8, Math.round(n * k)), b: new Float32Array(Math.max(8, Math.round(n * k))), i: 0 }));
            this.apL = mkAP([142, 107, 379, 277]); this.apR = mkAP([157, 113, 367, 263]);
            const base = [1327, 1423, 1559, 1697, 1811, 1951, 2087, 2221];
            this.dl = Float64Array.from(base, n => n * k * 1.0);
            const Lb = npow2(Math.ceil(2300 * k) + 64); this.lm = Lb - 1;
            this.lb = base.map(() => new Float32Array(Lb)); this.fw = 0;
            this.lpLo = new Float64Array(NL); this.lpHi = new Float64Array(NL);
            this.ph = Float64Array.from(base, (n, i) => i * 0.83); this.phInc = Float64Array.from(base, (n, i) => 2 * Math.PI * (0.17 + 0.061 * i) / sr);
            this.modA = 5 * k; this.modPrev = new Float64Array(NL); this.modNow = new Float64Array(NL);
            this.cL = [1, 1, -1, -1, 1, 1, -1, -1]; this.cR = [1, -1, 1, -1, 1, -1, 1, -1];
            this.gm = new Float64Array(NL); this.kb = new Float64Array(NL); this.aLo = 1 - Math.exp(-2 * Math.PI * 300 / sr); this.aHi = 0.5;
            this.st1 = new Float64Array(4); this.st2 = new Float64Array(4); this.fa = [0, 0]; this.ft = [0, 0]; this.fsh = [0, 0]; this.flv = [1, 1];
            this.outS = new Float64Array(2); this.aOut = 0.5;
            this.pdCur = 0; this.pdT = 0; this.egain = 0; this.wf = 1; this.mixv = 1; this.rt = 3;
            this.idle = 0; this.lvIn = [0, 0]; this.lvOut = [0, 0]; this.lvN = 0; this.dead = false;
            this.set(Object.assign({}, DEF, (options && options.processorOptions && options.processorOptions.p) || {}));
            this.pdCur = this.pdT;
            this.port.onmessage = e => {
                const d = e.data;
                if (d === "kill") this.dead = true;
                else if (d === "reset") this.clear();
                else if (d && d.p) this.set(Object.assign({}, DEF, d.p));
            };
        }
        clear() {
            this.pl.fill(0); this.pr.fill(0); this.lb.forEach(b => b.fill(0)); this.lpLo.fill(0); this.lpHi.fill(0);
            this.apL.concat(this.apR).forEach(a => a.b.fill(0)); this.st1.fill(0); this.st2.fill(0); this.outS.fill(0); this.idle = 0;
        }
        set(p) {
            const sr = this.sr, clamp = (v, a, b) => Math.max(a, Math.min(b, Number(v) || 0));
            this.p = p;
            const RT = clamp(p.time, 0.1, 40) * 1.135, bass = clamp(p.bassRT, 0.2, 6);   // 1.135: bù độ lệch đo được của mạch
            this.rt = RT; this.lateScale = 0.235 * Math.sqrt(3.57 / Math.max(0.3, RT));
            for (let i = 0; i < NL; i++) {
                const gm = Math.pow(10, -3 * this.dl[i] / (sr * RT)), gb = Math.pow(10, -3 * this.dl[i] / (sr * RT * bass));
                this.gm[i] = gm; this.kb[i] = gb / gm;
            }
            this.aHi = 1 - Math.exp(-2 * Math.PI * clamp(p.hiCut, 500, 20000) / sr);
            this.aOut = 1 - Math.exp(-2 * Math.PI * clamp(p.outFreq, 200, 20000) / sr);
            this.pdT = clamp(p.predelay, 0, 500) * sr / 1000;
            this.egain = p.early <= -40 ? 0 : Math.pow(10, clamp(p.early, -40, 12) / 20);
            this.wf = clamp(p.width, 0, 200) / 100;
            this.mixv = clamp(p.mix, 0, 100) / 100;
            this.apg = 0.72 * clamp(p.diffusion, 0, 100) / 100;
            [p.eF, p.lF].forEach((f, j) => {
                f = f || DEF.eF; this.ft[j] = FTYPES[f.type] != null ? FTYPES[f.type] : 0;
                this.fa[j] = 1 - Math.exp(-2 * Math.PI * clamp(f.freq, 20, 20000) / sr);
                this.fsh[j] = (f.shelf && f.shelf < 0) ? Math.pow(10, clamp(f.shelf, -60, 0) / 20) : 0;
                this.flv[j] = Math.pow(10, clamp(f.level, -60, 12) / 20);
            });
        }
        filt(j, ch, x) {
            const i = j * 2 + ch, a = this.fa[j], t = this.ft[j];
            let s = this.st1[i]; s += a * (x - s); this.st1[i] = s;
            let lp = s;
            if (t === 1 || t === 3) { let s2 = this.st2[i]; s2 += a * (s - s2); this.st2[i] = s2; lp = s2; }
            const sh = this.fsh[j];
            return (t >= 2 ? (x - lp) + sh * lp : lp + sh * (x - lp)) * this.flv[j];
        }
        process(inputs, outputs) {
            if (this.dead) return false;
            const inp = inputs[0], out = outputs[0], n = out[0].length;
            const iL = inp && inp[0], iR = (inp && inp[1]) || iL, oL = out[0], oR = out[1] || out[0];
            let pk = 0; if (iL) for (let i = 0; i < n; i++) { const v = Math.abs(iL[i]); if (v > pk) pk = v; }
            if (pk < 1e-8) this.idle += n; else this.idle = 0;
            if (this.idle > this.sr * (this.rt * 1.6 + 1.2)) { oL.fill(0); if (oR !== oL) oR.fill(0); return true; }
            const pm = this.pm, lm = this.lm, pl = this.pl, pr = this.pr, nT = this.nT;
            const tLt = this.tLt, tLg = this.tLg, tRt = this.tRt, tRg = this.tRg, lateOff = this.lateOff;
            const lb = this.lb, dl = this.dl, gm = this.gm, kb = this.kb, aLo = this.aLo, aHi = this.aHi, lpLo = this.lpLo, lpHi = this.lpHi;
            const ls = this.lateScale, cL = this.cL, cR = this.cR, apg = this.apg, mix = this.mixv, eg = this.egain, wf = this.wf, aOut = this.aOut;
            let fw = this.fw, pw = this.pw, mxI0 = 0, mxI1 = 0, mxO0 = 0, mxO1 = 0;
            for (let i = 0; i < NL; i++) { this.modPrev[i] = this.modNow[i]; this.ph[i] += this.phInc[i] * n; this.modNow[i] = this.modA * Math.sin(this.ph[i]); }
            const y = this.yv || (this.yv = new Float64Array(NL)), inl = this.inl || (this.inl = new Float64Array(NL));
            for (let s = 0; s < n; s++) {
                const xl = iL ? iL[s] : 0, xr = iR ? iR[s] : 0;
                const a0 = Math.abs(xl), a1 = Math.abs(xr); if (a0 > mxI0) mxI0 = a0; if (a1 > mxI1) mxI1 = a1;
                pl[pw] = xl; pr[pw] = xr;
                const dp = this.pdT - this.pdCur; this.pdCur += Math.abs(dp) < 0.5 ? dp : dp * 0.002;
                const base = pw - (this.pdCur | 0);
                let eL = 0, eR = 0;
                for (let t = 0; t < nT; t++) { eL += pl[(base - tLt[t]) & pm] * tLg[t]; eR += pr[(base - tRt[t]) & pm] * tRg[t]; }
                let dL = pl[(base - lateOff) & pm], dR = pr[(base - lateOff) & pm];
                for (let a = 0; a < 4; a++) {
                    let q = this.apL[a]; let bo = q.b[q.i], v = dL - apg * bo; q.b[q.i] = v; dL = bo + apg * v; if (++q.i >= q.n) q.i = 0;
                    q = this.apR[a]; bo = q.b[q.i]; v = dR - apg * bo; q.b[q.i] = v; dR = bo + apg * v; if (++q.i >= q.n) q.i = 0;
                }
                const f = s / n; let sum = 0;
                for (let i = 0; i < NL; i++) {
                    const pos = fw - dl[i] - (this.modPrev[i] + (this.modNow[i] - this.modPrev[i]) * f);
                    const i0 = Math.floor(pos), fr = pos - i0, b = lb[i];
                    let v = b[i0 & lm] * (1 - fr) + b[(i0 + 1) & lm] * fr;
                    lpLo[i] += aLo * (v - lpLo[i]);
                    v = gm[i] * (v + (kb[i] - 1) * lpLo[i]);
                    lpHi[i] += aHi * (v - lpHi[i]);
                    y[i] = lpHi[i]; sum += y[i];
                }
                const half = sum * (2 / NL);
                let lL = 0, lR = 0;
                for (let i = 0; i < NL; i++) {
                    lb[i][fw & lm] = (cL[i] * dL + cR[i] * dR) * 0.35 + (y[i] - half);
                    lL += cL[i] * y[i]; lR += cR[i] * y[i];
                }
                fw = (fw + 1) & lm; pw = (pw + 1) & pm;
                lL *= ls; lR *= ls;
                const m = (lL + lR) * 0.5, sd = (lL - lR) * 0.5 * wf; lL = m + sd; lR = m - sd;
                let wl = this.filt(0, 0, eL * eg) + this.filt(1, 0, lL), wr = this.filt(0, 1, eR * eg) + this.filt(1, 1, lR);
                this.outS[0] += aOut * (wl - this.outS[0]); this.outS[1] += aOut * (wr - this.outS[1]);
                const ol = xl * (1 - mix) + this.outS[0] * mix, orr = xr * (1 - mix) + this.outS[1] * mix;
                oL[s] = ol; if (oR !== oL) oR[s] = orr;
                const b0 = Math.abs(ol), b1 = Math.abs(orr); if (b0 > mxO0) mxO0 = b0; if (b1 > mxO1) mxO1 = b1;
            }
            this.fw = fw; this.pw = pw;
            this.lvIn[0] = Math.max(this.lvIn[0], mxI0); this.lvIn[1] = Math.max(this.lvIn[1], mxI1);
            this.lvOut[0] = Math.max(this.lvOut[0], mxO0); this.lvOut[1] = Math.max(this.lvOut[1], mxO1);
            if (++this.lvN >= 12) { this.port.postMessage({ i: this.lvIn.slice(), o: this.lvOut.slice() }); this.lvIn[0] = this.lvIn[1] = this.lvOut[0] = this.lvOut[1] = 0; this.lvN = 0; }
            return true;
        }
    }
    registerProcessor("hall-reverb", HallReverb);
}
// ───────────────────────── NOISE SUPPRESSOR (kiểu NS1: một fader duy nhất) ─────────────────────────
// Khử nhiễu nền bằng phổ: ước lượng nền nhiễu từng dải tần (bám theo chỗ nhỏ nhất, tăng chậm) rồi hạ độ lợi từng dải (kiểu Wiener).
function __ns1Worklet() {
    const N = 1024, H = 256, NB = N / 2 + 1, MASK = N - 1;
    class NoiseSuppressor extends AudioWorkletProcessor {
        constructor(options) {
            super();
            const sr = this.sr = sampleRate;
            this.p = Object.assign({ amount: 40, mode: "stereo" }, (options && options.processorOptions && options.processorOptions.p) || {});
            const lg = Math.log2(N);
            this.rev = new Uint16Array(N);
            for (let i = 0; i < N; i++) { let r = 0, x = i; for (let b = 0; b < lg; b++) { r = (r << 1) | (x & 1); x >>= 1; } this.rev[i] = r; }
            this.cs = new Float64Array(N / 2); this.sn = new Float64Array(N / 2);
            for (let i = 0; i < N / 2; i++) { this.cs[i] = Math.cos(2 * Math.PI * i / N); this.sn[i] = -Math.sin(2 * Math.PI * i / N); }
            this.win = Float64Array.from({ length: N }, (_, i) => Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)));
            this.re = new Float64Array(N); this.im = new Float64Array(N);
            this.inL = new Float32Array(N); this.inR = new Float32Array(N); this.aL = new Float32Array(N); this.aR = new Float32Array(N);
            this.t = 0;
            this.pf = new Float64Array(NB); this.pn = new Float64Array(NB); this.nz = new Float64Array(NB); this.nl = new Float64Array(NB);
            this.gs = new Float64Array(NB); this.gf = new Float64Array(NB); this.gs.fill(1); this.gf.fill(1);
            this.init = 0; this.rise = Math.pow(10, 3 * (H / sr) / 10); this.riseL = Math.pow(10, 0.12 * (H / sr) / 10);
            this.lvAcc = 0; this.lvN = 0; this.nfDb = -90; this.thDb = -90; this.grDb = 0; this.postN = 0; this.dead = false;
            this.port.onmessage = e => { const d = e.data; if (d === "kill") this.dead = true; else if (d === "reset") this.clear(); else if (d && d.p) this.p = Object.assign(this.p, d.p); };
        }
        clear() { this.inL.fill(0); this.inR.fill(0); this.aL.fill(0); this.aR.fill(0); this.pf.fill(0); this.pn.fill(0); this.nz.fill(0); this.nl.fill(0); this.gs.fill(1); this.gf.fill(1); this.init = 0; }
        fft(re, im, inv) {
            const n = N, rev = this.rev, cs = this.cs, sn = this.sn;
            for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
            for (let size = 2; size <= n; size <<= 1) {
                const half = size >> 1, step = n / size;
                for (let i = 0; i < n; i += size) {
                    for (let j = 0, k = 0; j < half; j++, k += step) {
                        const wr = cs[k], wi = inv ? -sn[k] : sn[k], a = i + j, b = a + half;
                        const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
                    }
                }
            }
        }
        frame() {
            const re = this.re, im = this.im, win = this.win, t0 = this.t - N, mono = this.p.mode === "mono";
            for (let i = 0; i < N; i++) {
                const l = this.inL[(t0 + i) & MASK], r = this.inR[(t0 + i) & MASK];
                if (mono) { re[i] = (l + r) * 0.5 * win[i]; im[i] = 0; } else { re[i] = l * win[i]; im[i] = r * win[i]; }
            }
            this.fft(re, im, false);
            const a = Math.max(0, Math.min(1, (Number(this.p.amount) || 0) / 100)), beta = 2 + 4 * a;
            const floorG = a < 0.005 ? 1 : Math.pow(10, -(a * 42) / 20);
            const pf = this.pf, pn = this.pn, nz = this.nz, nl = this.nl, gs = this.gs, gf = this.gf, rise = this.rise, riseL = this.riseL;
            let nzSum = 0, gSum = 0, en = 0;
            if (!this.init) { for (let i = 0; i < N; i++) en += re[i] * re[i] + im[i] * im[i]; }
            const live = this.init || en > 1e-6;          // đợi frame có tín hiệu rồi mới học nền (tránh khoá nền = 0 khi bắt đầu bằng im lặng)
            for (let k = 0; k < NB; k++) {
                const kk = (N - k) & MASK;
                const P = mono ? (re[k] * re[k] + im[k] * im[k]) : ((re[k] * re[k] + im[k] * im[k] + re[kk] * re[kk] + im[kk] * im[kk]) * 0.25);
                if (!this.init && live) { pf[k] = P; pn[k] = P; nz[k] = P; nl[k] = P; }
                pf[k] = 0.5 * pf[k] + 0.5 * P; pn[k] = 0.85 * pn[k] + 0.15 * P;
                nl[k] = pn[k] < nl[k] ? pn[k] : nl[k] * riseL;                          // nền thấp nhất lâu dài (tăng rất chậm)
                nz[k] = pn[k] < nz[k] ? nz[k] + 0.3 * (pn[k] - nz[k]) : nz[k] * rise;
                if (nz[k] > nl[k] * 100) nz[k] = nl[k] * 100;                           // nền nhiễu không thể vượt nền lâu dài quá +20 dB (giữ nốt kéo dài)
                const est = nz[k] * 1.4 + 1e-18, d = pf[k] / (beta * est), xi = d > 1 ? d - 1 : 0;
                const g = floorG + (1 - floorG) * (xi / (1 + xi));
                gs[k] += (g > gs[k] ? 0.6 : 0.12) * (g - gs[k]);
                nzSum += est;
            }
            if (live) this.init = 1;
            gf[0] = gs[0]; gf[NB - 1] = gs[NB - 1];
            for (let k = 1; k < NB - 1; k++) gf[k] = 0.25 * gs[k - 1] + 0.5 * gs[k] + 0.25 * gs[k + 1];
            for (let k = 0; k < NB; k++) { const g = gf[k]; gSum += g; re[k] *= g; im[k] *= g; if (k > 0 && k < NB - 1) { const m = N - k; re[m] *= g; im[m] *= g; } }
            this.nfDb = 10 * Math.log10(Math.max(1e-12, nzSum / NB / (N / 2)));
            this.thDb = this.nfDb + 10 * Math.log10(beta); this.grDb = 20 * Math.log10(Math.max(1e-4, gSum / NB));
            this.fft(re, im, true);
            const sc = 0.5 / N;
            for (let i = 0; i < N; i++) {
                const idx = (t0 + i) & MASK, w = win[i] * sc;
                this.aL[idx] += re[i] * w; this.aR[idx] += (mono ? re[i] : im[i]) * w;
            }
        }
        process(inputs, outputs) {
            if (this.dead) return false;
            const inp = inputs[0], out = outputs[0], oL = out[0], oR = out[1] || out[0], iL = inp && inp[0], iR = (inp && inp[1]) || iL, n = oL.length;
            let sq = 0;
            for (let s = 0; s < n; s++) {
                const l = iL ? iL[s] : 0, r = iR ? iR[s] : 0;
                this.inL[this.t & MASK] = l; this.inR[this.t & MASK] = r; sq += 0.5 * (l * l + r * r);
                this.t++;
                if (this.t >= N && (this.t % H) === 0) this.frame();
                const e = (this.t - N) & MASK;             // mẫu đã hoàn tất (trễ N-1 mẫu)
                oL[s] = this.aL[e]; if (oR !== oL) oR[s] = this.aR[e]; this.aL[e] = 0; this.aR[e] = 0;
            }
            this.lvAcc += sq / n; this.lvN++;
            if (++this.postN >= 14) {
                this.port.postMessage({ i: 10 * Math.log10(Math.max(1e-12, this.lvAcc / this.lvN)), nf: this.nfDb, th: this.thDb, gr: this.grDb });
                this.lvAcc = 0; this.lvN = 0; this.postN = 0;
            }
            return true;
        }
    }
    registerProcessor("ns-suppressor", NoiseSuppressor);
}
const PITCH_MODES = {                // chế độ: cỡ FFT + độ nhạy giữ transient
    transient: { label: "Transient", N: 2048, trans: 0.30, hint: "Giữ phần attack rõ (trống, gảy đàn, giọng nói). Trễ ~37 ms." },
    normal:    { label: "Normal",    N: 4096, trans: 0.45, hint: "Cân bằng, tốt cho bass và nhạc cụ. Trễ ~75 ms." },
    smooth:    { label: "Smooth",    N: 4096, trans: 0,    hint: "Mượt nhất cho âm kéo dài, pad, giọng hát. Trễ ~75 ms." }
};
const INTERVALS = [["Unison", 0], ["Minor 2nd", 1], ["Major 2nd", 2], ["Minor 3rd", 3], ["Major 3rd", 4], ["Perfect 4th", 5], ["Tritone", 6], ["Perfect 5th", 7], ["Minor 6th", 8], ["Major 6th", 9], ["Minor 7th", 10], ["Major 7th", 11], ["Octave", 12]];
const pitchTotal = p => p.semitones + p.cents / 100;
const pitchRatio = p => Math.pow(2, pitchTotal(p) / 12);
function pitchSetFromTotal(p, total) {                     // tách tổng nửa cung thành semitones + cents
    total = Math.max(-24, Math.min(24, Math.round(total * 100) / 100));
    let st = Math.trunc(total), ct = Math.round((total - st) * 100);
    p.semitones = st; p.cents = ct;
}
function pitchSyncFreq(p) { p.dest = Math.round(p.source * pitchRatio(p) * 100) / 100; }
function pitchNormalize(p) {
    p.semitones = Math.max(-24, Math.min(24, Math.round(Number(p.semitones) || 0))); p.cents = Math.max(-100, Math.min(100, Math.round(Number(p.cents) || 0)));
    p.source = Math.max(20, Math.min(20000, Number(p.source) || 440)); if (!PITCH_MODES[p.mode]) p.mode = "transient";
    p.mix = 1; pitchSyncFreq(p); return p;
}
const INSERT_FX = {
    pitch: {
        label: "Pitch Shift Stereo", vendor: "Cubase Web Studio",
        defaults: () => ({ semitones: 0, cents: 0, source: 440, dest: 440, mode: "transient", mix: 1 }),
        variant: p => p.mode,
        create(ctx, params) {
            const m = PITCH_MODES[params.mode] || PITCH_MODES.transient;
            const node = new AudioWorkletNode(ctx, "pitch-shifter", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit", processorOptions: { N: m.N, osamp: 8, trans: m.trans } });
            INSERT_FX.pitch.apply(node, params, ctx, false); return node;
        },
        apply(node, p, ctx, smooth) {
            const t = ctx.currentTime || 0, st = pitchTotal(p);
            if (smooth) { node.parameters.get("semitones").setTargetAtTime(st, t, 0.03); node.parameters.get("mix").setTargetAtTime(1, t, 0.03); }
            else { node.parameters.get("semitones").value = st; node.parameters.get("mix").value = 1; }
        }
    }
};
INSERT_FX.pitch.latency = (p, sr) => ((PITCH_MODES[p.mode] || PITCH_MODES.transient).N * 7 / 8) / sr;
INSERT_FX.ns1 = {
    label: "Noise Suppressor", vendor: "Cubase Web Studio",
    defaults: () => ({ amount: 40, mode: "stereo" }),
    normalize: p => { p.amount = Math.max(0, Math.min(100, Math.round((Number(p.amount) || 0) * 10) / 10)); if (p.mode !== "mono") p.mode = "stereo"; return p; },
    latency: (p, sr) => 1023 / sr,
    create(ctx, params) {
        const node = new AudioWorkletNode(ctx, "ns-suppressor", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit", processorOptions: { p: { amount: params.amount, mode: params.mode } } });
        node.port.onmessage = e => { node.lvl = e.data; };
        node.__sent = JSON.stringify({ amount: params.amount, mode: params.mode }); return node;
    },
    apply(node, p) { const j = JSON.stringify({ amount: p.amount, mode: p.mode }); if (node.__sent !== j) { node.__sent = j; node.port.postMessage({ p: JSON.parse(j) }); } }
};
// Bù độ trễ plugin (PDC): trả về độ trễ (giây) của chuỗi Insert đang bật trên track
function fxLatencySec(track, sr) {
    if (!insertFxActive(track)) return 0;
    let t = 0; (track.inserts.slots || []).forEach(sl => { if (sl && sl.on && INSERT_FX[sl.type] && INSERT_FX[sl.type].latency) t += INSERT_FX[sl.type].latency(sl.params, sr); });
    return t;
}
function maxFxLatency(trackList, sr) { let m = 0; trackList.forEach(t => { m = Math.max(m, fxLatencySec(t, sr)); }); return m; }
const FX_WORKLET_SRC = PITCH_WORKLET + "\n(" + __hallReverbWorklet.toString() + ")();\n(" + __ns1Worklet.toString() + ")();";
const fxReady = new WeakMap();                  // ctx -> Promise (đã nạp AudioWorklet chưa)
function ensureFxWorklet(ctx) {
    if (fxReady.has(ctx)) return fxReady.get(ctx);
    let p;
    if (!ctx.audioWorklet) p = Promise.reject(new Error("Trình duyệt không hỗ trợ AudioWorklet"));
    else {
        // blob: bị chặn khi mở file trực tiếp (file:// / content://) -> dự phòng bằng data: URL
        const viaBlob = () => { const url = URL.createObjectURL(new Blob([FX_WORKLET_SRC], { type: "text/javascript" })); return ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url)); };
        const viaData = () => ctx.audioWorklet.addModule("data:text/javascript;base64," + btoa(unescape(encodeURIComponent(FX_WORKLET_SRC))));
        p = viaBlob().catch(viaData).then(() => { ctx.__fxReady = true; });
    }
    p.catch(err => console.warn("Insert FX:", err.message || err));
    fxReady.set(ctx, p); return p;
}
// ───────────────────────── HALL REVERB: tham số, preset, plugin Insert + kênh FX ─────────────────────────
const RV_FILTERS = [["lp1", "1 Pole Lopass"], ["lp2", "2 Pole Lopass"], ["hp1", "1 Pole Hipass"], ["hp2", "2 Pole Hipass"]];
const reverbDefaults = () => ({ predelay: 25, time: 3.5706, outFreq: 6000, diffusion: 75, hiCut: 4750, bassRT: 1.75, width: 100, early: -2.5, mix: 100,
    eF: { type: "lp1", level: 0, freq: 6500, shelf: 0 }, lF: { type: "lp1", level: -4.5, freq: 6000, shelf: 0 }, fsel: "late", cat: "Large Halls", preset: "Large Hall 1" });
const rvClamp = (v, a, b) => Math.max(a, Math.min(b, v));
const RV_SPEC = [
    { k: "predelay", name: "Predelay", lo: 0, hi: 500, ulo: 0, uhi: 250, fmt: v => v.toFixed(2) + " ms" },
    { k: "time", name: "Reverb Time", lo: 0.1, hi: 40, ulo: 0.2, uhi: 20, log: 1, fmt: v => v.toFixed(4) + " sec" },
    { k: "outFreq", name: "Rvb Out Freq", lo: 200, hi: 20000, ulo: 200, uhi: 20000, log: 1, fmt: v => Math.round(v) + "Hz" },
    { k: "diffusion", name: "Diffusion", lo: 0, hi: 100, ulo: 0, uhi: 100, fmt: v => Math.round(v) + "%" },
    { k: "hiCut", name: "RT HiCut", lo: 500, hi: 20000, ulo: 1000, uhi: 20000, log: 1, fmt: v => Math.round(v) + "Hz" },
    { k: "bassRT", name: "BassRT", lo: 0.2, hi: 6, ulo: 0.25, uhi: 4, log: 1, fmt: v => v.toFixed(2) + "x" },
    { k: "width", name: "Tail Width", lo: 0, hi: 200, ulo: 0, uhi: 150, fmt: v => v < 0.5 ? "Mono" : (Math.abs(v - 100) < 0.5 ? "Stereo" : Math.round(v) + "%") },
    { k: "early", name: "Early Level", lo: -40, hi: 12, ulo: -40, uhi: 6, fmt: v => v <= -39.9 ? "−∞ dB" : v.toFixed(1) + " dB" },
    { k: "mix", name: "Mix", lo: 0, hi: 100, ulo: 0, uhi: 100, fmt: v => Math.round(v) + "%" }
];
const rvPos = (sp, v) => rvClamp(sp.log ? Math.log(v / sp.ulo) / Math.log(sp.uhi / sp.ulo) : (v - sp.ulo) / (sp.uhi - sp.ulo), 0, 1);
const rvVal = (sp, t) => sp.log ? sp.ulo * Math.pow(sp.uhi / sp.ulo, t) : sp.ulo + t * (sp.uhi - sp.ulo);
function rvParse(sp, str) {
    str = String(str).trim().toLowerCase(); if (sp.k === "width") { if (str.startsWith("mono")) return 0; if (str.startsWith("stereo")) return 100; }
    if (sp.k === "early" && /^-?(inf|∞|−∞)/.test(str)) return -40;
    const v = parseFloat(str.replace(",", ".").replace("−", "-")); return isFinite(v) ? v : null;
}
function reverbNormalize(p) {
    const d = reverbDefaults();
    RV_SPEC.forEach(sp => { const v = Number(p[sp.k]); p[sp.k] = isFinite(v) ? rvClamp(v, sp.lo, sp.hi) : d[sp.k]; });
    ["eF", "lF"].forEach(k => {
        const f = (p[k] && typeof p[k] === "object") ? p[k] : (p[k] = {});          // sửa tại chỗ để các tham chiếu cũ vẫn đúng
        Object.keys(d[k]).forEach(n => { if (f[n] === undefined) f[n] = d[k][n]; }); if (!RV_FILTERS.some(x => x[0] === f.type)) f.type = "lp1";
        f.level = rvClamp(Number(f.level) || 0, -24, 6); f.freq = rvClamp(Number(f.freq) || 6000, 200, 20000);
        f.shelf = Number(f.shelf) < -0.4 ? rvClamp(Number(f.shelf), -24, -0.5) : 0;
    });
    p.fsel = p.fsel === "early" ? "early" : "late"; p.cat = String(p.cat || d.cat); p.preset = String(p.preset || "");
    return p;
}
// [predelay, time, outFreq, diffusion, hiCut, bassRT, width, early]
const REVERB_PRESETS = {
    "Large Halls": { "Large Hall 1": [25, 3.5706, 6000, 75, 4750, 1.75, 100, -2.5], "Large Hall 2": [35, 4.8, 7000, 80, 5500, 1.3, 100, -4], "Concert Hall": [30, 2.8, 8000, 70, 6500, 1.2, 100, -3], "Cathedral": [60, 7.5, 5000, 85, 3500, 1.6, 100, -8] },
    "Small Halls": { "Small Hall": [15, 1.8, 9000, 70, 7000, 1.1, 100, -3], "Studio Hall": [10, 1.4, 10000, 65, 8000, 1.0, 100, -2], "Warm Hall": [20, 2.2, 5500, 75, 4000, 1.4, 90, -4] },
    "Rooms": { "Small Room": [5, 0.6, 12000, 60, 9000, 0.9, 80, -1], "Wood Room": [8, 0.9, 8000, 65, 6000, 1.1, 85, -2], "Live Room": [12, 1.2, 10000, 70, 8000, 1.0, 100, -3] },
    "Plates": { "Bright Plate": [0, 1.6, 14000, 90, 12000, 0.8, 100, -40], "Vocal Plate": [10, 2.0, 11000, 85, 9000, 0.9, 100, -40], "Dark Plate": [5, 2.4, 6000, 90, 5000, 1.0, 100, -40] },
    "Vocal": { "Vocal Hall": [30, 2.4, 9000, 75, 6500, 0.9, 100, -6], "Pop Vocal": [20, 1.6, 10000, 70, 8000, 0.8, 100, -6], "Ballad Vocal": [45, 3.2, 8000, 80, 6000, 1.0, 100, -5] },
    "Special": { "Ambience": [0, 0.5, 12000, 50, 10000, 0.8, 100, -6], "Huge Space": [80, 12, 4500, 90, 3500, 2.0, 100, -10] }
};
const RV_KEYS = ["predelay", "time", "outFreq", "diffusion", "hiCut", "bassRT", "width", "early"];
const rvUser = () => { try { return JSON.parse(localStorage.getItem("cws.rvPresets") || "{}"); } catch (_) { return {}; } };
function rvPresetList(cat) { return cat === "User" ? Object.keys(rvUser()) : Object.keys(REVERB_PRESETS[cat] || {}); }
function rvCats() { return Object.keys(REVERB_PRESETS).concat(Object.keys(rvUser()).length ? ["User"] : []); }
function rvLoadPreset(p, cat, name) {
    if (cat === "User") { const u = rvUser()[name]; if (!u) return false; const keep = p.mix; Object.assign(p, JSON.parse(JSON.stringify(u))); p.mix = keep; }
    else { const a = (REVERB_PRESETS[cat] || {})[name]; if (!a) return false; RV_KEYS.forEach((k, i) => { p[k] = a[i]; }); }
    p.cat = cat; p.preset = name; reverbNormalize(p); return true;
}
const reverbTail = p => Math.min(30, p.time * 1.25 + p.predelay / 1000 + 0.5);
// ── Insert plugin ──
INSERT_FX.reverb = {
    label: "Hall Reverb", vendor: "Cubase Web Studio",
    defaults: () => { const p = reverbDefaults(); p.mix = 30; return p; },
    normalize: p => reverbNormalize(p),
    create(ctx, params) {
        const node = new AudioWorkletNode(ctx, "hall-reverb", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit", processorOptions: { p: JSON.parse(JSON.stringify(params)) } });
        node.port.onmessage = e => { node.lvl = e.data; };
        if (typeof OfflineAudioContext !== "undefined" && !(ctx instanceof OfflineAudioContext) && ctx.createAnalyser) { node.an = ctx.createAnalyser(); node.an.fftSize = 1024; node.an.smoothingTimeConstant = 0.82; node.connect(node.an); }
        node.__sent = JSON.stringify(params); return node;
    },
    apply(node, p) { const j = JSON.stringify(p); if (node.__sent !== j) { node.__sent = j; node.port.postMessage({ p: JSON.parse(j) }); } }
};
// ── Kênh FX (Send): một bộ reverb dùng chung cho mọi track ──
const fxReverb = { on: true, level: 1, params: Object.assign(reverbDefaults(), { mix: 100 }) };
SEND_DESTS.reverb = {
    label: "FX 1 · Hall Reverb", edit: () => openReverbWindow({ key: "fx:reverb", title: "FX 1 · Hall Reverb", params: fxReverb.params, isSend: true }),
    build(ctx, destination) {
        const input = ctx.createGain(), ret = ctx.createGain(); ret.gain.value = fxReverb.on ? fxReverb.level : 0; ret.connect(destination);
        const info = { input, ret, node: null }; ctx.__rv = info;
        const attach = () => {
            if (info.node) return;
            try { const n = INSERT_FX.reverb.create(ctx, fxReverb.params); info.node = n; input.connect(n); n.connect(ret); } catch (e) { console.warn("Reverb:", e.message || e); }
        };
        const off = typeof OfflineAudioContext !== "undefined" && ctx instanceof OfflineAudioContext;
        if (off) { if (ctx.__needReverb && ctx.__fxReady) attach(); }
        else if (ctx.__fxReady) attach();
        else if (ctx.audioWorklet) ensureFxWorklet(ctx).then(attach).catch(() => {});
        return input;
    }
};
function applyReverbSend() {
    const info = audioContext && audioContext.__rv; if (!info) return;
    if (info.node) INSERT_FX.reverb.apply(info.node, fxReverb.params);
    info.ret.gain.setTargetAtTime(fxReverb.on ? fxReverb.level : 0, audioContext.currentTime, 0.02);
}
const reverbSendUsed = track => track.sendsOn !== false && (track.sendSlots || []).some(sl => sl.on && sl.dest === "reverb" && sl.level > 0.001);
// ── Cửa sổ plugin ──
function rvFilterResp(f, hz) {                 // đáp ứng biên độ (dB) của bộ lọc Early / Late
    const x = hz / f.freq, one = f.type.endsWith("1");
    const lpRe = one ? 1 / (1 + x * x) : (1 - x * x) / Math.pow(1 + x * x, 2) * 1, lpIm = one ? -x / (1 + x * x) : (-2 * x) / Math.pow(1 + x * x, 2);
    const sh = f.shelf < 0 ? Math.pow(10, f.shelf / 20) : 0;
    let re, im;
    if (f.type.startsWith("lp")) { re = lpRe + sh * (1 - lpRe); im = lpIm - sh * lpIm; } else { re = (1 - lpRe) + sh * lpRe; im = -lpIm + sh * lpIm; }
    return 20 * Math.log10(Math.max(1e-6, Math.hypot(re, im)) * Math.pow(10, f.level / 20));
}
function openReverbWindow(o) {
    const key = o.key, p = o.params; reverbNormalize(p);
    if (fxWindows.has(key)) { fxWindows.get(key).el.style.zIndex = ++fxZ; return; }
    const slot = o.track ? o.track.inserts.slots[o.i] : null;
    const onChange = () => { if (o.isSend) applyReverbSend(); else refreshChannelAudio(); };
    const getNode = () => o.isSend ? (audioContext && audioContext.__rv && audioContext.__rv.node) : (trackNodes.get(o.track)?.insertIO?.[o.i]?.fx || null);
    const el = document.createElement("div"); el.className = "fxwin fx-reverb"; el.style.zIndex = ++fxZ;
    const ww = Math.min(innerWidth * 0.96, 700);
    el.style.left = (innerWidth < 900 ? Math.max(6, (innerWidth - ww) / 2) : Math.max(6, Math.min(innerWidth - ww - 6, 200 + fxWindows.size * 26))) + "px"; el.style.top = (innerHeight < 560 ? 4 : Math.max(6, 60 + fxWindows.size * 26)) + "px";
    el.innerHTML =
      '<div class="fx-title"><span class="fx-name"></span><button class="fx-x" title="Đóng">×</button></div>' +
      '<div class="rv-body">' +
        '<div class="rv-top"><button class="rv-pwr" title="Bật / tắt plugin">' + PWR_SVG + '</button>' +
          '<label>Category<select class="rv-cat"></select></label><label>Preset<select class="rv-pre"></select></label></div>' +
        '<div class="rv-mid">' +
          '<div class="rv-meters"><canvas class="rv-mt"></canvas></div>' +
          '<div class="rv-disp"><canvas class="rv-cv"></canvas><span class="rv-cap">Decay theo dải tần · phổ trực tiếp</span></div>' +
          '<div class="rv-filt"><div class="rv-fgw"><canvas class="rv-fg"></canvas></div>' +
            '<div class="rv-fsel"><button data-s="early">EARLY</button><button data-s="late">LATE</button></div>' +
            '<select class="rv-ft"></select><div class="rv-knobs"></div></div>' +
        '</div>' +
        '<div class="rv-faders"></div>' +
        '<div class="rv-foot"><button class="rv-edit on" title="Ẩn / hiện các fader">Edit</button><button class="rv-cmp" title="So sánh với preset gốc">Compare</button><button class="rv-store" title="Lưu preset của bạn">Store</button><span class="rv-lat"></span></div>' +
      '</div>';
    const $q = s => el.querySelector(s);
    // ---- fader dọc + ô giá trị (double-click để gõ số)
    const fHost = $q(".rv-faders"), cols = {};
    let cmp = { on: false, stash: null }, snap = null;
    const snapshot = () => { const c = JSON.parse(JSON.stringify(p)); delete c.mix; return JSON.stringify(c); };
    const touched = () => { cmp.on = false; $q(".rv-cmp").classList.remove("on"); };
    const commit = () => { reverbNormalize(p); onChange(); sync(); };
    const typeEdit = (valEl, text, apply) => {
        const inp = document.createElement("input"); inp.className = "rv-in"; inp.value = text; valEl.replaceWith(inp); inp.focus(); inp.select();
        let done = false; const fin = ok => { if (done) return; done = true; if (ok) apply(inp.value); inp.replaceWith(valEl); sync(); };
        inp.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") fin(true); else if (e.key === "Escape") fin(false); });
        inp.addEventListener("blur", () => fin(true));
    };
    RV_SPEC.forEach(sp => {
        const col = document.createElement("div"); col.className = "rvf";
        col.innerHTML = '<div class="rvf-name"></div><div class="rvf-val" title="Double-click để gõ số"></div><div class="rvf-track" title="Kéo để chỉnh · double-click: về mặc định"><div class="rvf-cap"></div></div>';
        col.querySelector(".rvf-name").textContent = sp.name; fHost.appendChild(col);
        const tr = col.querySelector(".rvf-track"), cap = col.querySelector(".rvf-cap"), val = col.querySelector(".rvf-val");
        const setFromY = y => { const r = tr.getBoundingClientRect(), ch = cap.offsetHeight || 22, t = rvClamp(1 - (y - r.top - ch / 2) / Math.max(1, r.height - ch), 0, 1); p[sp.k] = rvVal(sp, t); touched(); commit(); };
        tr.addEventListener("pointerdown", e => { e.preventDefault(); tr.setPointerCapture(e.pointerId); setFromY(e.clientY); const mv = ev => setFromY(ev.clientY), up = () => { tr.removeEventListener("pointermove", mv); tr.removeEventListener("pointerup", up); tr.removeEventListener("pointercancel", up); }; tr.addEventListener("pointermove", mv); tr.addEventListener("pointerup", up); tr.addEventListener("pointercancel", up); });
        tr.addEventListener("dblclick", () => { p[sp.k] = reverbDefaults()[sp.k]; touched(); commit(); });
        val.addEventListener("dblclick", () => typeEdit(val, String(sp.fmt(p[sp.k])).replace(/[^\d.\-a-zA-Z∞−]/g, "").replace(/(sec|ms|dB|Hz|x)$/i, ""), s => { const v = rvParse(sp, s); if (v != null) { p[sp.k] = v; touched(); commit(); } }));
        cols[sp.k] = { tr, cap, val };
    });
    // ---- núm xoay (Level / Freq / Shelf) cho bộ lọc đang chọn
    const fsel = () => p.fsel === "early" ? p.eF : p.lF;
    const KN = [
        { k: "level", name: "LEVEL", fmt: v => v.toFixed(1) + " dB", pos: v => (v + 24) / 30, val: t => -24 + t * 30, def: f => f === p.eF ? 0 : -4.5 },
        { k: "freq", name: "FREQ", fmt: v => Math.round(v) + "Hz", pos: v => Math.log(v / 200) / Math.log(100), val: t => 200 * Math.pow(100, t), def: () => 6000 },
        { k: "shelf", name: "SHELF", fmt: v => v < 0 ? v.toFixed(1) + " dB" : "OFF", pos: v => v < 0 ? -v / 24 : 0, val: t => t < 0.02 ? 0 : -24 * t, def: () => 0 }
    ];
    const kHost = $q(".rv-knobs"), kn = {};
    KN.forEach(d => {
        const w = document.createElement("div"); w.className = "rvk";
        w.innerHTML = '<div class="rvk-val" title="Double-click để gõ số"></div><div class="rvk-dial" title="Kéo lên / xuống · double-click: mặc định"><i></i></div><div class="rvk-name">' + d.name + '</div>';
        kHost.appendChild(w); const dial = w.querySelector(".rvk-dial"), val = w.querySelector(".rvk-val");
        dial.addEventListener("pointerdown", e => {
            e.preventDefault(); dial.setPointerCapture(e.pointerId); const y0 = e.clientY, t0 = rvClamp(d.pos(fsel()[d.k]), 0, 1);
            const mv = ev => { const t = rvClamp(t0 + (y0 - ev.clientY) / 150, 0, 1); fsel()[d.k] = d.val(t); touched(); commit(); }, up = () => { dial.removeEventListener("pointermove", mv); dial.removeEventListener("pointerup", up); dial.removeEventListener("pointercancel", up); };
            dial.addEventListener("pointermove", mv); dial.addEventListener("pointerup", up); dial.addEventListener("pointercancel", up);
        });
        dial.addEventListener("dblclick", () => { const f = fsel(); f[d.k] = d.def(f); touched(); commit(); });
        val.addEventListener("dblclick", () => typeEdit(val, d.k === "shelf" && fsel().shelf >= 0 ? "0" : String(Math.round(fsel()[d.k] * 10) / 10), s => { const v = parseFloat(String(s).replace(",", ".")); if (isFinite(v)) { fsel()[d.k] = d.k === "shelf" ? -Math.abs(v) : v; touched(); commit(); } }));
        kn[d.k] = { dial, val, d };
    });
    $q(".rv-ft").innerHTML = RV_FILTERS.map(f => '<option value="' + f[0] + '">' + f[1] + "</option>").join("");
    $q(".rv-ft").addEventListener("change", e => { fsel().type = e.target.value; touched(); commit(); });
    el.querySelectorAll(".rv-fsel button").forEach(b => b.addEventListener("click", () => { p.fsel = b.dataset.s; sync(); }));
    // ---- preset
    const catSel = $q(".rv-cat"), preSel = $q(".rv-pre");
    const fillCats = () => { catSel.innerHTML = rvCats().map(c => '<option>' + c + "</option>").join(""); catSel.value = p.cat; if (catSel.value !== p.cat) { catSel.value = rvCats()[0]; } };
    const fillPres = () => { const l = rvPresetList(catSel.value); preSel.innerHTML = '<option value="">— Edited —</option>' + l.map(n => '<option>' + n + "</option>").join(""); };
    const loadPreset = (cat, name) => { if (rvLoadPreset(p, cat, name)) { snap = snapshot(); touched(); onChange(); sync(); } };
    catSel.addEventListener("change", () => { const l = rvPresetList(catSel.value); if (l.length) loadPreset(catSel.value, l[0]); else { p.cat = catSel.value; sync(); } });
    preSel.addEventListener("change", () => { if (preSel.value) loadPreset(catSel.value, preSel.value); });
    $q(".rv-store").addEventListener("click", () => {
        const name = (prompt("Tên preset của bạn:", "") || "").trim(); if (!name) return;
        const u = rvUser(), c = JSON.parse(snapshot()); c.cat = "User"; c.preset = name; u[name] = c;
        try { localStorage.setItem("cws.rvPresets", JSON.stringify(u)); } catch (_) {}
        p.cat = "User"; p.preset = name; snap = snapshot(); fillCats(); sync(); setStatus("Đã lưu preset: " + name);
    });
    $q(".rv-cmp").addEventListener("click", () => {
        if (!snap) snap = snapshot();
        if (!cmp.on) { cmp.stash = JSON.stringify(p); const keep = p.mix, c = JSON.parse(snap); Object.assign(p, c); p.mix = keep; cmp.on = true; }
        else { Object.assign(p, JSON.parse(cmp.stash)); cmp.on = false; }
        $q(".rv-cmp").classList.toggle("on", cmp.on); reverbNormalize(p); onChange(); sync();
    });
    $q(".rv-edit").addEventListener("click", () => { fHost.hidden = !fHost.hidden; $q(".rv-edit").classList.toggle("on", !fHost.hidden); });
    $q(".rv-pwr").addEventListener("click", () => {
        if (o.isSend) { fxReverb.on = !fxReverb.on; applyReverbSend(); renderMixer(); } else if (slot) { slot.on = !slot.on; refreshChannelAudio(); renderInsertSlots(); }
        sync();
    });
    // ---- vẽ
    const fit = cv => {   // đo theo khung chứa (canvas nằm tuyệt đối nên không ảnh hưởng bố cục) và giới hạn kích thước
        const par = cv.parentElement, d = Math.min(2, window.devicePixelRatio || 1);
        const w = rvClamp(Math.round(par.clientWidth * d), 8, 2400), h = rvClamp(Math.round(par.clientHeight * d), 8, 1200);
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } return d;
    };
    const FQ = (f, w, lo, hi) => w * Math.log(f / lo) / Math.log(hi / lo);
    const rtAt = f => p.time * (1 + (p.bassRT - 1) / (1 + Math.pow(f / 300, 2))) / (1 + 3 * Math.pow(f / p.hiCut, 2));
    const level0 = f => { const x = f / p.outFreq; return -10 * Math.log10(1 + x * x) + rvFilterResp(p.lF, f); };
    function drawDisp() {
        const cv = $q(".rv-cv"), d = fit(cv), c = cv.getContext("2d"), w = cv.width, h = cv.height; c.clearRect(0, 0, w, h);
        c.fillStyle = "#0e1114"; c.fillRect(0, 0, w, h); c.font = (10 * d) + "px sans-serif"; c.fillStyle = "#59636b"; c.strokeStyle = "#1e252b"; c.lineWidth = 1;
        [100, 1000, 10000].forEach(f => { const x = Math.round(FQ(f, w, 30, 18000)) + .5; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke(); c.fillText(f >= 1000 ? f / 1000 + "k" : f, x + 3 * d, h - 4 * d); });
        const cols = ["rgba(232,116,42,.78)", "rgba(111,191,74,.74)", "rgba(63,183,176,.78)", "rgba(47,111,224,.85)"], top = h * 0.1, span = h * 0.78;
        for (let j = 0; j < 4; j++) {
            const t = j * p.time * 0.22; c.beginPath(); c.moveTo(0, h);
            for (let x = 0; x <= w; x += 3) { const f = 30 * Math.pow(18000 / 30, x / w), db = rvClamp(level0(f) - 60 * t / Math.max(0.05, rtAt(f)), -60, 6); c.lineTo(x, top + span * (6 - db) / 66); }
            c.lineTo(w, h); c.closePath(); c.fillStyle = cols[j]; c.fill();
        }
        const an = getNode()?.an;
        if (an) {
            const buf = (an.__b = an.__b || new Uint8Array(an.frequencyBinCount)); an.getByteFrequencyData(buf);
            const sr = audioContext?.sampleRate || 48000; c.beginPath(); c.moveTo(0, h);
            for (let i = 1; i < buf.length; i++) { const f = i * sr / an.fftSize; if (f < 30 || f > 18000) continue; c.lineTo(FQ(f, w, 30, 18000), h - buf[i] / 255 * h * 0.9); }
            c.lineTo(w, h); c.closePath(); c.fillStyle = "rgba(255,255,255,.14)"; c.fill(); c.strokeStyle = "rgba(255,255,255,.65)"; c.lineWidth = d; c.stroke();
        }
    }
    function drawFilt() {
        const cv = $q(".rv-fg"), d = fit(cv), c = cv.getContext("2d"), w = cv.width, h = cv.height; c.clearRect(0, 0, w, h);
        c.fillStyle = "#0e1114"; c.fillRect(0, 0, w, h); c.font = (9 * d) + "px sans-serif"; c.strokeStyle = "#1e252b"; c.fillStyle = "#59636b"; c.lineWidth = 1;
        const Y = db => h * (6 - rvClamp(db, -60, 6)) / 66;
        [0, -12, -24, -36, -48, -60].forEach(db => { const y = Math.round(Y(db)) + .5; c.beginPath(); c.moveTo(0, y); c.lineTo(w, y); c.stroke(); if (db) c.fillText(String(db), 3 * d, y - 2 * d); });
        [100, 1000, 10000].forEach(f => { const x = Math.round(FQ(f, w, 20, 20000)) + .5; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke(); c.fillText(f >= 1000 ? f / 1000 + "k" : f, x + 2 * d, h - 3 * d); });
        [[p.eF, "#ff5b4a", "early"], [p.lF, "#3fa7ff", "late"]].forEach(([f, col, id]) => {
            c.beginPath(); c.strokeStyle = col; c.lineWidth = (p.fsel === id ? 2.4 : 1.2) * d; c.globalAlpha = p.fsel === id ? 1 : .6;
            for (let x = 0; x <= w; x += 2) { const hz = 20 * Math.pow(1000, x / w), y = Y(rvFilterResp(f, hz)); x ? c.lineTo(x, y) : c.moveTo(x, y); } c.stroke(); c.globalAlpha = 1;
        });
    }
    const mt = { v: [0, 0, 0, 0] };
    function drawMeters() {
        const cv = $q(".rv-mt"), d = fit(cv), c = cv.getContext("2d"), w = cv.width, h = cv.height, nd = getNode(), lv = nd && nd.lvl;
        const raw = lv ? [lv.i[0], lv.i[1], lv.o[0], lv.o[1]] : [0, 0, 0, 0];
        raw.forEach((x, i) => { mt.v[i] = Math.max(x, mt.v[i] * 0.86); });
        c.clearRect(0, 0, w, h); c.fillStyle = "#0e1114"; c.fillRect(0, 0, w, h);
        const bw = w * 0.17, gap = w * 0.06, xs = [w * 0.06, w * 0.06 + bw + gap, w * 0.58, w * 0.58 + bw + gap], top = 14 * d, bot = h - 4 * d;
        c.fillStyle = "#59636b"; c.font = (9 * d) + "px sans-serif"; c.fillText("IN", xs[0] + 2 * d, 10 * d); c.fillText("OUT", xs[2] - 1 * d, 10 * d);
        for (let i = 0; i < 4; i++) {
            c.fillStyle = "#1a2025"; c.fillRect(xs[i], top, bw, bot - top);
            const db = 20 * Math.log10(Math.max(1e-5, mt.v[i])), t = rvClamp((db + 60) / 60, 0, 1), n = Math.floor(t * 20);
            for (let s = 0; s < n; s++) { const y = bot - (s + 1) * (bot - top) / 20; c.fillStyle = s > 17 ? "#e5533d" : s > 13 ? "#d6d33a" : "#39c25a"; c.fillRect(xs[i], y + 1, bw, (bot - top) / 20 - 2); }
        }
    }
    let raf = 0; const tick = () => { if (!el.isConnected) return; drawMeters(); drawDisp(); raf = requestAnimationFrame(tick); };
    // ---- đồng bộ UI với tham số
    function sync() {
        const name = o.isSend ? o.title : (o.track.name + ": Ins. " + (o.i + 1) + " - Hall Reverb");
        $q(".fx-name").textContent = name;
        RV_SPEC.forEach(sp => {
            const c = cols[sp.k], h = c.tr.clientHeight || 120, ch = c.cap.offsetHeight || 22;
            c.cap.style.top = ((1 - rvPos(sp, p[sp.k])) * (h - ch)) + "px"; if (c.val.isConnected) c.val.textContent = sp.fmt(p[sp.k]);
        });
        const f = fsel();
        KN.forEach(d => { const k = kn[d.k]; if (k.val.isConnected) k.val.textContent = d.fmt(f[d.k]); k.dial.firstChild.style.transform = "rotate(" + (-135 + rvClamp(d.pos(f[d.k]), 0, 1) * 270) + "deg)"; });
        $q(".rv-ft").value = f.type;
        el.querySelectorAll(".rv-fsel button").forEach(b => b.classList.toggle("on", b.dataset.s === p.fsel));
        const on = o.isSend ? fxReverb.on : (slot ? slot.on : true); $q(".rv-pwr").classList.toggle("on", on); el.classList.toggle("fx-off", !on);
        if (catSel.value !== p.cat && rvCats().includes(p.cat)) catSel.value = p.cat; fillPres();
        let edited = true;
        if (rvPresetList(catSel.value).includes(p.preset)) {
            const ref = catSel.value === "User" ? rvUser()[p.preset] : (REVERB_PRESETS[catSel.value] || {})[p.preset];
            if (ref) edited = Array.isArray(ref) ? RV_KEYS.some((k, i) => Math.abs(p[k] - ref[i]) > 1e-6) : RV_KEYS.some(k => Math.abs(p[k] - ref[k]) > 1e-6);
        }
        preSel.value = edited ? "" : p.preset;
        $q(".rv-lat").textContent = "Tail ≈ " + reverbTail(p).toFixed(1) + " s" + (o.isSend ? " · Send: Mix nên 100%" : "");
        drawFilt();
    }
    // ---- cửa sổ: kéo / đóng / ưu tiên
    $q(".fx-x").addEventListener("click", () => { cancelAnimationFrame(raf); el.remove(); fxWindows.delete(key); });
    el.addEventListener("pointerdown", () => { el.style.zIndex = ++fxZ; });
    el.addEventListener("keydown", e => e.stopPropagation());
    const bar = $q(".fx-title");
    bar.addEventListener("pointerdown", e => {
        if (e.target.closest("button")) return;
        const r = el.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top; bar.setPointerCapture(e.pointerId);
        const mv = ev => { el.style.left = Math.max(0, Math.min(innerWidth - 80, ev.clientX - ox)) + "px"; el.style.top = Math.max(0, Math.min(innerHeight - 30, ev.clientY - oy)) + "px"; };
        const up = () => { bar.removeEventListener("pointermove", mv); bar.removeEventListener("pointerup", up); bar.removeEventListener("pointercancel", up); };
        bar.addEventListener("pointermove", mv); bar.addEventListener("pointerup", up); bar.addEventListener("pointercancel", up);
    });
    document.body.appendChild(el);
    fxWindows.set(key, { el, sync: () => { cancelAnimationFrame(raf); sync(); raf = requestAnimationFrame(tick); } });
    fillCats(); fillPres(); snap = snapshot(); sync(); requestAnimationFrame(() => { sync(); }); raf = requestAnimationFrame(tick);
}
const makeInsertSlots = () => Array.from({ length: INSERT_SLOTS }, () => null);
const insertFxActive = track => !!(track.inserts && track.inserts.on !== false && (track.inserts.slots || []).some(sl => sl && sl.on));
// Mỗi slot có sẵn 2 node in/out; nếu có plugin đang bật thì in -> fx -> out, ngược lại in -> out
function reconcileInsert(ctx, track, io, slot) {
    const def = slot && INSERT_FX[slot.type];
    const want = (slot && slot.on && track.inserts.on !== false && ctx.__fxReady && def) ? slot.type + (def.variant ? ":" + def.variant(slot.params) : "") : null;
    if (io.type !== want) {
        try { io.in.disconnect(); } catch (_) {}
        if (io.fx) { killFx(io.fx); io.fx = null; }
        if (want) { io.fx = def.create(ctx, slot.params); io.in.connect(io.fx); io.fx.connect(io.out); }
        else io.in.connect(io.out);
        io.type = want;
    }
    // plugin chạy 2 kênh: nguồn mono bị nhân đôi sang L/R nên to hơn 3 dB so với khi bypass (mono qua panner bị -3 dB) → bù lại
    const own = allClips().filter(c => c.track === track && c.buffer);
    const monoSrc = track.mono || (own.length > 0 && own.every(c => c.buffer.numberOfChannels === 1));
    io.out.gain.value = (io.fx && monoSrc) ? Math.SQRT1_2 : 1;
    if (io.fx) def.apply(io.fx, slot.params, ctx, ctx === audioContext);
}

function makeTrackNodes(ctx, destination, track, audible) {
    const gain = ctx.createGain();
    gain.gain.value = audible ? track.volume : 0;
    if (track.mono) { gain.channelCount = 1; gain.channelCountMode = "explicit"; gain.channelInterpretation = "speakers"; }
    const panner = ctx.createStereoPanner();
    panner.pan.value = track.pan;
    if (!track.eq) track.eq = makeEq();
    const filters = track.eq.bands.map(b => { const f = ctx.createBiquadFilter(); f.type = b.type; return f; });
    applyEq(filters, track, 0, false);
    if (!track.inserts.slots) track.inserts.slots = makeInsertSlots();
    const insertIO = [];
    let prev = gain;
    for (let i = 0; i < INSERT_SLOTS; i++) {
        const io = { in: ctx.createGain(), out: ctx.createGain(), fx: null, type: undefined };
        prev.connect(io.in); prev = io.out; insertIO.push(io);
        reconcileInsert(ctx, track, io, track.inserts.slots[i]);
    }
    prev.connect(filters[0]); filters.forEach((f, i) => { if (i) filters[i - 1].connect(f); });
    filters[filters.length - 1].connect(panner); panner.connect(destination);
    let analyser = null;
    if (ctx.createAnalyser && !(ctx instanceof OfflineAudioContext)) { analyser = ctx.createAnalyser(); analyser.fftSize = 1024; panner.connect(analyser); }
    if (!track.sendSlots) track.sendSlots = makeSendSlots();
    const bus = getFxBus(ctx, destination), sends = [];
    track.sendSlots.forEach(slot => Object.keys(bus).forEach(key => {
        const g = ctx.createGain(); g.gain.value = slotLevel(track, slot, key);
        panner.connect(g); g.connect(bus[key]); sends.push({ slot, key, g });
    }));
    return { gain, panner, analyser, filters, sends, insertIO };
}

// Xếp lịch phát một clip (dùng chung cho phát realtime và export offline).
// `when`: thời điểm bắt đầu trên đồng hồ ctx; `elapsed`: đã bỏ qua bao nhiêu giây đầu clip.
function scheduleClip(ctx, clip, destination, when, elapsed) {
    const offset = clip.sourceOffset + elapsed;
    const length = Math.min(clip.duration - elapsed, clip.buffer.duration - offset);
    if (length <= 0.001) return null;

    const fadeIn = Math.max(0, Math.min(clip.duration, clip.fadeIn || 0));
    const fadeOut = Math.max(0, Math.min(clip.duration - fadeIn, clip.fadeOut || 0));
    const gainAt = tau => {
        let g = 1;
        if (fadeIn > 0 && tau < fadeIn) g = Math.min(g, tau / fadeIn);
        if (fadeOut > 0 && tau > clip.duration - fadeOut) g = Math.min(g, (clip.duration - tau) / fadeOut);
        return Math.max(0, Math.min(1, g)) * (clip.gain ?? 1);
    };
    const gain = ctx.createGain();
    const end = elapsed + length;
    const points = [elapsed, fadeIn, clip.duration - fadeOut, end]
        .filter(p => p >= elapsed - 1e-9 && p <= end + 1e-9).sort((x, y) => x - y);
    gain.gain.setValueAtTime(gainAt(elapsed), when);
    let last = elapsed;
    for (const p of points) {
        if (p - last < 1e-6) continue;
        gain.gain.linearRampToValueAtTime(gainAt(p), when + (p - elapsed));
        last = p;
    }
    const source = ctx.createBufferSource();
    source.buffer = clip.buffer;
    source.connect(gain); gain.connect(destination);
    source.start(when, offset, length);
    return { source, gain };
}

async function playAudio() {
    if (isPlaying || isStarting) return;
    const clips = allClips().filter(c => c.buffer);
    if (!clips.length) { setStatus("Chưa có audio. Bấm Import Audio để thêm nhạc."); return; }
    isStarting = true;
    try {
        const context = getAudioContext();
        if (context.state !== "running") await context.resume();
        if (context.state !== "running") throw new Error("Trình duyệt đang chặn âm thanh. Hãy bấm vào trang rồi bấm Play lại.");

        stopSources();
        masterGainNode.gain.cancelScheduledValues(context.currentTime);
        masterGainNode.gain.setValueAtTime(masterVolume, context.currentTime);

        if (loopOn() && (playPosition < locators.left || playPosition >= locators.right)) playPosition = locators.left;
        else if (playPosition >= projectEnd() - 0.01) playPosition = 0;   // ở cuối dự án thì phát lại từ đầu

        const now = context.currentTime + 0.05;   // lead nhỏ để lịch phát kịp
        tracks.forEach(track => trackNodes.set(track, makeTrackNodes(context, masterGainNode, track, trackAudible(track))));

        const mL = maxFxLatency(tracks, context.sampleRate);
        for (const clip of clips) {
            if (clip.muted || clip.start + clip.duration <= playPosition + 0.001) continue;
            const elapsed = Math.max(0, playPosition - clip.start);
            const when = now + Math.max(0, clip.start - playPosition) + (mL - fxLatencySec(clip.track, context.sampleRate));
            const item = scheduleClip(context, clip, trackNodes.get(clip.track).gain, when, elapsed);
            if (item) activeSources.push(item);
        }
        if (!activeSources.length) {
            stopSources();
            setStatus("Không có clip nào để phát từ vị trí Playhead (kiểm tra Mute / vị trí Playhead).");
            return;
        }
        playbackStartPosition = playPosition;
        playbackStartTime = now + mL;
        isPlaying = true;
        setStatus("Playing · " + activeSources.length + " clip(s)");
        setWake(true);
        if (animationFrame) cancelAnimationFrame(animationFrame);
        animationFrame = requestAnimationFrame(animatePlayback);
    } catch (error) {
        console.error("Playback error:", error);
        isPlaying = false;
        stopSources();
        setStatus("Lỗi phát nhạc: " + (error?.message || error));
        $("recordingStatus").textContent = "AUDIO: Playback Error";
    } finally {
        isStarting = false;
    }
}

function currentPlayPosition() {
    if (!isPlaying) return playPosition;
    return playbackStartPosition + Math.max(0, getAudioContext().currentTime - playbackStartTime);
}

function animatePlayback() {
    if (!isPlaying) return;
    playPosition = currentPlayPosition();
    updatePlayhead(); updateTransport(); updateMeter();
    followPlayhead();
    if (loopOn() && playPosition >= locators.right) {
        isPlaying = false; stopSources();
        playPosition = locators.left;
        playAudio();
        return;
    }
    if (playPosition >= projectEnd()) {
        stopAudio(false);
        playPosition = projectEnd(); updatePlayhead(); updateTransport();
        setStatus("Playback complete");
        return;
    }
    animationFrame = requestAnimationFrame(animatePlayback);
}

function followPlayhead() {
    const x = playPosition * pixelsPerSecond;
    const left = timelineElement.scrollLeft, width = timelineElement.clientWidth;
    if (x > left + width - 30 || x < left) timelineElement.scrollLeft = Math.max(0, x - 80);
}

const meterBuffer = new Float32Array(1024);
const peakOf = analyser => {
    analyser.getFloatTimeDomainData(meterBuffer);
    let peak = 0;
    for (let i = 0; i < meterBuffer.length; i++) { const v = Math.abs(meterBuffer[i]); if (v > peak) peak = v; }
    return peak;
};
function updateMeter() {
    if (!masterAnalyser) return;
    const peak = peakOf(masterAnalyser);
    meterLevel = Math.max(peak, meterLevel * 0.9);
    if (masterMeterEl) masterMeterEl.style.height = (dbToFader(gainToDb(meterLevel)) * 100) + "%";
    trackNodes.forEach((n, track) => {
        if (!n.analyser) return;
        n.level = Math.max(peakOf(n.analyser), (n.level || 0) * 0.9);
        meterStrips.forEach(m => { if (m.track === track || (m.track === "inspector" && selectedTrack === track)) m.api.setMeter(n.level); });
    });
}
function clearMeters() {
    meterLevel = 0;
    if (masterMeterEl) masterMeterEl.style.height = "0%";
    meterStrips.forEach(m => m.api.setMeter(0));
}

function pauseAudio() {
    if (!isPlaying) return;
    setWake(false);
    playPosition = currentPlayPosition();
    isPlaying = false;
    stopSources();
    clearMeters();
    if (animationFrame) cancelAnimationFrame(animationFrame);
    animationFrame = null;
    updatePlayhead(); updateTransport();
    setStatus("Paused · " + formatTime(playPosition));
}

function stopAudio(reset = true) {
    setWake(false);
    if (isPlaying) playPosition = currentPlayPosition();
    isPlaying = false;
    stopSources();
    if (animationFrame) { cancelAnimationFrame(animationFrame); animationFrame = null; }
    if (reset) playPosition = 0;
    updatePlayhead(); updateTransport();
    clearMeters();
    setStatus(reset ? "Stopped · Returned to Start" : "Stopped");
}

let seekTimer = null, seekLast = 0, seekPending = null;
function doRestart(pos) {
    if (!isPlaying) return;
    try { rescheduleSources(pos); }
    catch (e) { console.error(e); isPlaying = false; stopSources(); playPosition = pos; playAudio(); return; }
    updatePlayhead(); updateTransport();
}
// pos: vị trí cần phát tiếp (mặc định: vị trí hiện tại). Nhiều lần bấm liên tiếp được gộp lại (~70ms).
function restartPlayback(pos) {
    if (!isPlaying) return;
    if (pos === undefined) pos = currentPlayPosition();
    pos = Math.max(0, pos);
    // playhead nhảy ngay, âm thanh theo sau
    playbackStartPosition = pos; playbackStartTime = getAudioContext().currentTime; playPosition = pos;
    updatePlayhead(); updateTransport();
    const t = performance.now(), wait = 70 - (t - seekLast);
    if (!seekTimer && wait <= 0) { seekLast = t; seekPending = null; doRestart(pos); return; }
    seekPending = pos;
    if (!seekTimer) seekTimer = setTimeout(() => {
        seekTimer = null; seekLast = performance.now();
        const p = seekPending; seekPending = null;
        if (isPlaying && p != null) doRestart(p);
    }, Math.max(0, wait));
}
function seekTo(time) {
    playPosition = Math.max(0, time);
    updatePlayhead(); updateTransport();
    if (isPlaying) restartPlayback(playPosition);
}

// ───────────────────────── LOCATORS (Left / Right) ─────────────────────────
function syncLocators() {
    if (locators.auto) { locators.left = 0; locators.right = projectEnd(); }
    locators.left = Math.max(0, locators.left);
    if (locators.right < locators.left) locators.right = locators.left;
    updateLocatorUI();
}
function parseTimeInput(text) {
    text = String(text).trim().replace(",", ".");
    if (text.includes(":")) { const [m, s] = text.split(":"); return (Number(m) || 0) * 60 + (Number(s) || 0); }
    return Number(text) || 0;
}
function updateLocatorUI() {
    const l = $("locL"), r = $("locR");
    if (l && document.activeElement !== l) l.value = formatTime(locators.left);
    if (r && document.activeElement !== r) r.value = formatTime(locators.right);
    drawLocators();
}
function drawLocators() {
    rulerElement.querySelectorAll(".loc-el").forEach(e => e.remove());
    timelineContent.querySelectorAll(".loc-line").forEach(e => e.remove());
    const L = locators.left * pixelsPerSecond, R = locators.right * pixelsPerSecond;
    const add = (parent, cls, left, width, text, extra) => {
        const d = document.createElement("div");
        d.className = cls; d.style.left = left + "px";
        if (width !== null) d.style.width = width + "px";
        if (text) d.textContent = text;
        if (extra) Object.assign(d.dataset, extra);
        parent.appendChild(d); return d;
    };
    add(rulerElement, "loc-el loc-band", L, Math.max(0, R - L));
    add(rulerElement, "loc-el loc-handle loc-left", L, null, "L", { loc: "left" }).title = "Left Locator — kéo để đổi";
    add(rulerElement, "loc-el loc-handle loc-right", R - 15, null, "R", { loc: "right" }).title = "Right Locator — kéo để đổi";
    add(timelineContent, "loc-line", L, null);
    add(timelineContent, "loc-line", R, null);
    rulerElement.querySelectorAll(".mk-el").forEach(e => e.remove());
    timelineContent.querySelectorAll(".mk-line").forEach(e => e.remove());
    markers.slice().sort((a, b) => a.t - b.t).forEach((m, i) => {
        const x = m.t * pixelsPerSecond;
        const f = add(rulerElement, "mk-el", x, null, null, { mk: m.id });
        f.innerHTML = "<b>" + (i + 1) + "</b><span></span>"; f.querySelector("span").textContent = m.name; f.title = m.name + " — " + formatTime(m.t) + " (bấm để nhảy tới, chuột phải để sửa)";
        add(timelineContent, "mk-line", x, null);
    });
}
$("addMarkerButton").addEventListener("click", () => addMarker());
$("prevMarkerButton").addEventListener("click", () => jumpMarker(-1));
$("nextMarkerButton").addEventListener("click", () => jumpMarker(1));
$("clearMarkersButton").addEventListener("click", () => { if (markers.length) { markers.length = 0; drawLocators(); setStatus("Đã xoá tất cả marker."); } });
function addMarker(t, name) {
    t = Math.max(0, t === undefined ? playPosition : t);
    if (markers.some(m => Math.abs(m.t - t) < 0.01)) { setStatus("Đã có marker tại vị trí này."); return null; }
    const m = { id: ++markerSeq, t, name: name || "Marker " + (markers.length + 1) }; markers.push(m);
    drawLocators(); setStatus("Marker " + m.name + " tại " + formatTime(t)); return m;
}
function jumpMarker(dir) {
    const eps = 0.001, list = markers.map(m => m.t).filter(t => dir > 0 ? t > playPosition + eps : t < playPosition - eps).sort((a, b) => a - b);
    if (!list.length) { setStatus(dir > 0 ? "Không còn marker phía sau." : "Không còn marker phía trước."); return; }
    seekTo(dir > 0 ? list[0] : list[list.length - 1]); followPlayhead();
}
function markerMenu(m) {
    return [{ label: "Nhảy tới marker", run: () => seekTo(m.t) },
        { label: "Đổi tên marker…", run: () => { const v = (prompt("Tên marker:", m.name) || "").trim(); if (v) { m.name = v; drawLocators(); } } },
        { label: "Đặt Playhead rồi lưu lại vị trí", run: () => { m.t = playPosition; drawLocators(); } },
        "-", { label: "Xoá marker", run: () => { markers.splice(markers.indexOf(m), 1); drawLocators(); } }];
}
function dragLocator(which, event, host) {
    host.setPointerCapture?.(event.pointerId);
    const move = e => {
        let t = snapTime(timeFromClientX(e.clientX));
        locators.auto = false;
        if (which === "left") locators.left = Math.min(t, locators.right);
        else locators.right = Math.max(t, locators.left);
        updateLocatorUI();
    };
    const done = () => {
        host.removeEventListener("pointermove", move);
        host.removeEventListener("pointerup", done);
        host.removeEventListener("pointercancel", done);
        setStatus("Locators: " + formatTime(locators.left) + " → " + formatTime(locators.right));
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerup", done);
    host.addEventListener("pointercancel", done);
}
function locatorsFromSelection() {
    let a, b;
    if (hasRange()) { a = rangeSelection.start; b = rangeSelection.end; }
    else if (selectedClips.size) {
        const list = [...selectedClips];
        a = Math.min(...list.map(c => c.start)); b = Math.max(...list.map(c => c.start + c.duration));
    } else { setStatus("Chọn một vùng (Range tool) hoặc clip để đặt Locators."); return; }
    locators.auto = false; locators.left = a; locators.right = b;
    updateLocatorUI();
    setStatus("Locators = vùng chọn: " + formatTime(a) + " → " + formatTime(b));
}
function locatorsAuto() { locators.auto = true; syncLocators(); setStatus("Locators: toàn bộ dự án"); }
["locL", "locR"].forEach(id => $(id).addEventListener("change", () => {
    locators.auto = false;
    locators[id === "locL" ? "left" : "right"] = Math.max(0, parseTimeInput($(id).value));
    if (id === "locL" && locators.left > locators.right) locators.right = locators.left;
    if (id === "locR" && locators.right < locators.left) locators.left = locators.right;
    updateLocatorUI();
}));
$("locFromSel").addEventListener("click", locatorsFromSelection);
$("locAuto").addEventListener("click", locatorsAuto);

// ───────────────────────── EXPORT AUDIO MIXDOWN ─────────────────────────
function writeStr(view, o, s) { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); }

function writeSamples(view, offset, audioBuffer, bits, littleEndian) {
    const channels = audioBuffer.numberOfChannels, length = audioBuffer.length;
    const data = []; for (let c = 0; c < channels; c++) data.push(audioBuffer.getChannelData(c));
    let o = offset;
    for (let i = 0; i < length; i++) for (let c = 0; c < channels; c++) {
        const s = Math.max(-1, Math.min(1, data[c][i]));
        if (bits === 32) { view.setFloat32(o, s, littleEndian); o += 4; }
        else if (bits === 24) {
            const v = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
            if (littleEndian) { view.setUint8(o, v & 255); view.setUint8(o + 1, (v >> 8) & 255); view.setUint8(o + 2, (v >> 16) & 255); }
            else { view.setUint8(o, (v >> 16) & 255); view.setUint8(o + 1, (v >> 8) & 255); view.setUint8(o + 2, v & 255); }
            o += 3;
        } else { view.setInt16(o, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), littleEndian); o += 2; }
    }
}
function encodeWav(audioBuffer, bits = 16) {
    const ch = audioBuffer.numberOfChannels, sr = audioBuffer.sampleRate, bps = bits / 8;
    const dataLen = audioBuffer.length * ch * bps;
    const view = new DataView(new ArrayBuffer(44 + dataLen));
    writeStr(view, 0, "RIFF"); view.setUint32(4, 36 + dataLen, true); writeStr(view, 8, "WAVE");
    writeStr(view, 12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, bits === 32 ? 3 : 1, true);
    view.setUint16(22, ch, true); view.setUint32(24, sr, true); view.setUint32(28, sr * ch * bps, true);
    view.setUint16(32, ch * bps, true); view.setUint16(34, bits, true);
    writeStr(view, 36, "data"); view.setUint32(40, dataLen, true);
    writeSamples(view, 44, audioBuffer, bits, true);
    return new Blob([view], { type: "audio/wav" });
}
function encodeAiff(audioBuffer, bits = 16) {
    const ch = audioBuffer.numberOfChannels, sr = audioBuffer.sampleRate, bps = bits / 8;
    const dataLen = audioBuffer.length * ch * bps, pad = dataLen % 2;
    const total = 12 + 26 + 16 + dataLen + pad;
    const view = new DataView(new ArrayBuffer(total));
    writeStr(view, 0, "FORM"); view.setUint32(4, total - 8, false); writeStr(view, 8, "AIFF");
    writeStr(view, 12, "COMM"); view.setUint32(16, 18, false); view.setUint16(20, ch, false);
    view.setUint32(22, audioBuffer.length, false); view.setUint16(26, bits, false);
    const e = Math.floor(Math.log2(sr));
    view.setUint16(28, e + 16383, false);
    view.setBigUint64(30, BigInt(sr) << BigInt(63 - e), false);
    writeStr(view, 38, "SSND"); view.setUint32(42, dataLen + 8, false); view.setUint32(46, 0, false); view.setUint32(50, 0, false);
    writeSamples(view, 54, audioBuffer, bits, false);
    return new Blob([view], { type: "audio/aiff" });
}

const exportDialog = $("exportDialog");
const EX_KEY = "cws_export_settings", EX_PRESET_KEY = "cws_export_presets";
const EX_BUILTIN = {
    "Studio 24-bit / 48 kHz":   { format: "wav", rate: 48000, bits: 24, channels: "stereo", normalize: false, normDb: -0.1, dither: false },
    "CD Master 16-bit / 44.1 kHz": { format: "wav", rate: 44100, bits: 16, channels: "stereo", normalize: true, normDb: -0.3, dither: true },
    "Hi-Res 24-bit / 96 kHz":   { format: "wav", rate: 96000, bits: 24, channels: "stereo", normalize: false, normDb: -0.1, dither: false },
    "Mono Voice 16-bit / 44.1 kHz": { format: "wav", rate: 44100, bits: 16, channels: "mono", normalize: true, normDb: -1, dither: true },
    "AIFF 24-bit / 48 kHz":     { format: "aiff", rate: 48000, bits: 24, channels: "stereo", normalize: false, normDb: -0.1, dither: false }
};
let exportDirHandle = null;
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} };

function readExportSettings() {
    return {
        format: $("exFormat").value, rate: Number($("exRate").value), bits: Number($("exBits").value),
        channels: $("exChannels").value, normalize: $("exNormalize").checked, normDb: Number($("exNormDb").value) || 0,
        dither: $("exDither").checked, separate: $("exSeparate").checked, stamp: $("exStamp").checked,
        importMode: $("exImport").value, close: $("exClose").checked
    };
}
function applyExportSettings(s) {
    if (!s) return;
    const set = (id, v) => { if (v !== undefined) $(id).value = String(v); };
    const chk = (id, v) => { if (v !== undefined) $(id).checked = !!v; };
    set("exFormat", s.format); set("exRate", s.rate); set("exBits", s.bits); set("exChannels", s.channels);
    set("exNormDb", s.normDb); set("exImport", s.importMode);
    chk("exNormalize", s.normalize); chk("exDither", s.dither); chk("exSeparate", s.separate); chk("exStamp", s.stamp); chk("exClose", s.close);
    refreshExportInfo();
}
function refreshPresetList(selected) {
    const sel = $("exPreset"), user = lsGet(EX_PRESET_KEY, {});
    sel.innerHTML = '<option value="">— Preset —</option>';
    Object.keys(EX_BUILTIN).forEach(n => sel.insertAdjacentHTML("beforeend", `<option value="b:${n}">${n}</option>`));
    Object.keys(user).forEach(n => sel.insertAdjacentHTML("beforeend", `<option value="u:${n}">★ ${n}</option>`));
    if (selected) sel.value = selected;
}
$("exPreset").addEventListener("change", () => {
    const v = $("exPreset").value; if (!v) return;
    const [kind, ...rest] = v.split(":"), name = rest.join(":");
    applyExportSettings(kind === "b" ? EX_BUILTIN[name] : lsGet(EX_PRESET_KEY, {})[name]);
});
$("exPresetSave").addEventListener("click", () => {
    const name = prompt("Tên preset:", "");
    if (!name || !name.trim()) return;
    const all = lsGet(EX_PRESET_KEY, {}); all[name.trim()] = readExportSettings(); lsSet(EX_PRESET_KEY, all);
    refreshPresetList("u:" + name.trim());
});
$("exPresetDel").addEventListener("click", () => {
    const v = $("exPreset").value;
    if (!v.startsWith("u:")) { $("exStatus").textContent = "Chỉ xoá được preset do bạn tạo (★)."; return; }
    const all = lsGet(EX_PRESET_KEY, {}); delete all[v.slice(2)]; lsSet(EX_PRESET_KEY, all);
    refreshPresetList();
});

function exportRangeBounds() {
    const mode = $("exRange").value;
    if (mode === "selection" && hasRange()) return { start: rangeSelection.start, end: rangeSelection.end };
    if (mode === "all") return { start: 0, end: projectEnd() };
    return { start: locators.left, end: locators.right };
}
function pickedExportTracks() {
    return [...$("exTracks").querySelectorAll("input[data-id]:checked")].map(b => tracks[Number(b.dataset.id)]);
}
function refreshExportInfo() {
    const { start, end } = exportRangeBounds();
    const len = Math.max(0, end - start);
    const aiff = $("exFormat").value === "aiff";
    $("exBits").querySelector('option[value="32"]').disabled = aiff;
    if (aiff && $("exBits").value === "32") $("exBits").value = "24";
    const bits = Number($("exBits").value), ch = $("exChannels").value === "mono" ? 1 : 2, rate = Number($("exRate").value);
    const files = $("exSeparate").checked ? Math.max(1, pickedExportTracks().length) : 1;
    const mb = len * rate * ch * bits / 8 * files / 1048576;
    $("exInfo").textContent = formatTime(start) + " → " + formatTime(end) + "  ·  " + len.toFixed(2) + " s  ·  ≈ " + mb.toFixed(1) + " MB" + (files > 1 ? "  ·  " + files + " file" : "");
    $("exLeft").value = formatTime(start); $("exRight").value = formatTime(end);
    const locMode = $("exRange").value === "locators";
    $("exLeft").disabled = $("exRight").disabled = !locMode;
    $("exDither").disabled = bits !== 16;
    $("exNormDb").disabled = !$("exNormalize").checked;
    $("exZipNote").hidden = !($("exSeparate").checked && files > 1 && !exportDirHandle);
}
function openExportDialog() {
    syncLocators();
    $("exName").value = ($("projectName").value || "Mixdown").trim();
    refreshPresetList();
    applyExportSettings(lsGet(EX_KEY));
    $("exRange").querySelector('option[value="selection"]').disabled = !hasRange();
    if ($("exRange").value === "selection" && !hasRange()) $("exRange").value = "locators";
    const list = $("exTracks"); list.innerHTML = "";
    const master = document.createElement("div"); master.className = "mx-tree-root"; master.textContent = "▾ Stereo Out"; list.appendChild(master);
    tracks.forEach((track, i) => {
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox"; box.dataset.id = String(i);
        box.checked = trackAudible(track) && track.clips.length > 0;
        box.addEventListener("change", refreshExportInfo);
        const sw = document.createElement("i"); sw.style.background = track.color || "#4c8fd1";
        label.append(box, sw, document.createTextNode(track.name + (track.clips.length ? "" : " (trống)")));
        list.appendChild(label);
    });
    $("exStatus").textContent = ""; $("exProgress").hidden = true;
    $("exPathLabel").textContent = exportDirHandle ? "📁 " + exportDirHandle.name : "Thư mục Downloads của trình duyệt";
    refreshExportInfo();
    exportDialog.hidden = false;
    $("exName").focus();
}
function closeExportDialog() { exportDialog.hidden = true; }
["exRange", "exFormat", "exRate", "exBits", "exChannels", "exNormalize", "exSeparate"].forEach(id => $(id).addEventListener("change", refreshExportInfo));
["exLeft", "exRight"].forEach(id => $(id).addEventListener("change", () => {
    locators.auto = false;
    locators[id === "exLeft" ? "left" : "right"] = Math.max(0, parseTimeInput($(id).value));
    if (locators.right < locators.left) { if (id === "exLeft") locators.right = locators.left; else locators.left = locators.right; }
    updateLocatorUI(); refreshExportInfo();
}));
$("exSelAll").addEventListener("click", () => { $("exTracks").querySelectorAll("input[data-id]").forEach(b => b.checked = true); refreshExportInfo(); });
$("exSelNone").addEventListener("click", () => { $("exTracks").querySelectorAll("input[data-id]").forEach(b => b.checked = false); refreshExportInfo(); });
$("exCancel").addEventListener("click", closeExportDialog);
$("exBrowse").addEventListener("click", async () => {
    if (!window.showDirectoryPicker) { $("exStatus").textContent = "Trình duyệt này không cho chọn thư mục — file sẽ vào Downloads (dùng Chrome/Edge để chọn thư mục)."; return; }
    try {
        exportDirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
        $("exPathLabel").textContent = "📁 " + exportDirHandle.name; refreshExportInfo();
    } catch (_) { /* người dùng huỷ */ }
});
$("exPathClear").addEventListener("click", () => { exportDirHandle = null; $("exPathLabel").textContent = "Thư mục Downloads của trình duyệt"; refreshExportInfo(); });
exportDialog.addEventListener("pointerdown", e => { if (e.target === exportDialog) closeExportDialog(); });

// ── render / xử lý / ghi file ──
async function renderMixdown(clips, start, end, rate, channels) {
    const rvSend = fxReverb.on && clips.some(c => reverbSendUsed(c.track));
    let tail = clips.some(c => hasSends(c.track)) ? 3 : (clips.some(c => insertFxActive(c.track)) ? 0.1 : 0);
    if (rvSend) tail = Math.max(tail, reverbTail(fxReverb.params));
    clips.forEach(c => (c.track.inserts?.slots || []).forEach(sl => { if (sl && sl.on && sl.type === "reverb" && c.track.inserts.on !== false) tail = Math.max(tail, reverbTail(sl.params)); }));          // chừa đuôi reverb/delay khi có Send, và độ trễ của plugin
    const mL = maxFxLatency([...new Set(clips.map(c => c.track))], rate);
    const offline = new OfflineAudioContext(channels, Math.max(1, Math.ceil((end - start + tail + mL) * rate)), rate);
    offline.__needReverb = rvSend;
    if (rvSend || clips.some(c => insertFxActive(c.track))) { try { await ensureFxWorklet(offline); } catch (_) {} }
    const master = offline.createGain();
    master.gain.value = masterVolume;
    master.connect(offline.destination);
    const nodes = new Map();
    clips.forEach(clip => {
        if (!nodes.has(clip.track)) nodes.set(clip.track, makeTrackNodes(offline, master, clip.track, true));
        scheduleClip(offline, clip, nodes.get(clip.track).gain, Math.max(0, clip.start - start) + (mL - fxLatencySec(clip.track, rate)), Math.max(0, start - clip.start));
    });
    const rendered = await offline.startRendering();
    const skip = Math.round(mL * rate);
    if (!skip) return rendered;
    const out = new AudioBuffer({ length: Math.max(1, rendered.length - skip), numberOfChannels: rendered.numberOfChannels, sampleRate: rendered.sampleRate });
    for (let c = 0; c < rendered.numberOfChannels; c++) out.copyToChannel(rendered.getChannelData(c).subarray(skip), c);
    return out;
}
function postProcess(buffer, opts) {
    let peak = 0;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
        const d = buffer.getChannelData(c);
        for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; }
    }
    let note = "";
    const target = Math.pow(10, Math.min(0, opts.normDb) / 20);
    let gain = 1;
    if (opts.normalize && peak > 0) { gain = target / peak; note = "normalized " + opts.normDb + " dB"; }
    else if (peak > 1 && opts.bits !== 32) { gain = 0.98 / peak; note = "tự giảm âm lượng"; }
    const dither = opts.dither && opts.bits === 16;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
        const d = buffer.getChannelData(c);
        for (let i = 0; i < d.length; i++) {
            let v = d[i] * gain;
            if (dither) v += (Math.random() - Math.random()) / 32768;     // TPDF dither ±1 LSB
            d[i] = v;
        }
    }
    return note + (dither ? (note ? ", " : "") + "dither" : "");
}
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
async function makeZip(files) {   // ZIP "store" (không nén) — đủ cho file audio
    const enc = new TextEncoder(), parts = [], central = [];
    let offset = 0;
    const d = new Date(), dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    for (const f of files) {
        const data = new Uint8Array(await f.blob.arrayBuffer()), name = enc.encode(f.name), crc = crc32(data);
        const h = new DataView(new ArrayBuffer(30));
        h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
        h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true);
        h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
        parts.push(h, name, data);
        const c = new DataView(new ArrayBuffer(46));
        c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
        c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true);
        c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
        central.push(c, name);
        offset += 30 + name.length + data.length;
    }
    const centralSize = central.reduce((n, p) => n + (p.byteLength ?? p.length), 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end], { type: "application/zip" });
}
function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function saveExportFiles(files, baseName) {
    if (exportDirHandle) {
        try {
            for (const f of files) {
                const fh = await exportDirHandle.getFileHandle(f.name, { create: true });
                const w = await fh.createWritable(); await w.write(f.blob); await w.close();
            }
            return "thư mục " + exportDirHandle.name;
        } catch (error) { console.warn("Ghi vào thư mục thất bại, chuyển sang Downloads", error); exportDirHandle = null; }
    }
    if (files.length === 1) { downloadBlob(files[0].blob, files[0].name); return "Downloads"; }
    downloadBlob(await makeZip(files), baseName + ".zip");
    return "Downloads (.zip)";
}
function importRenderedAsTrack(buffer, name, start) {
    const snap = captureEditState();
    const track = addTrack("Audio");
    track.name = name; track.element.querySelector("strong").textContent = name;
    const wav = encodeWav(buffer, 24);
    return wav.arrayBuffer().then(bytes => {
        const clip = { id: makeId(), name, buffer, sourceBytes: bytes, assetId: makeId(), start, sourceOffset: 0,
            duration: buffer.duration, fadeIn: 0, fadeOut: 0, track, element: null };
        track.clips.push(clip); renderClip(clip);
        pushSnapshot(snap); afterEdit();
    });
}

async function runExport() {
    const status = $("exStatus"), go = $("exGo"), bar = $("exProgress");
    try {
        const { start, end } = exportRangeBounds();
        if (end - start < 0.01) { status.textContent = "Vùng xuất quá ngắn — kiểm tra Left / Right Locator."; return; }
        const opts = readExportSettings();
        const channels = opts.channels === "mono" ? 1 : 2;
        const picked = pickedExportTracks();
        const inRange = t => t.clips.filter(c => !c.muted && c.start + c.duration > start && c.start < end);
        const groups = opts.separate ? picked.map(t => ({ label: t.name, clips: inRange(t) })).filter(g => g.clips.length)
                                     : [{ label: "", clips: picked.flatMap(inRange) }].filter(g => g.clips.length);
        if (!groups.length) { status.textContent = "Không có clip nào trong vùng xuất (kiểm tra track đã chọn / vùng)."; return; }
        lsSet(EX_KEY, opts);
        go.disabled = true; bar.hidden = false;
        let base = ($("exName").value || "Mixdown").trim().replace(/[\\/:*?"<>|]+/g, "_") || "Mixdown";
        if (opts.stamp) { const n = new Date(), p = v => String(v).padStart(2, "0"); base += "_" + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) + "-" + p(n.getHours()) + p(n.getMinutes()); }
        const ext = opts.format === "aiff" ? ".aif" : ".wav";
        const files = [], notes = [], rendered = [];
        let i = 0;
        for (const g of groups) {
            status.textContent = "Đang render " + (++i) + "/" + groups.length + (g.label ? " — " + g.label : "") + "...";
            await new Promise(r => setTimeout(r, 30));
            const buf = await renderMixdown(g.clips, start, end, opts.rate, channels);
            const note = postProcess(buf, opts);
            if (note && !notes.includes(note)) notes.push(note);
            const blob = opts.format === "aiff" ? encodeAiff(buf, opts.bits) : encodeWav(buf, opts.bits);
            files.push({ name: base + (g.label ? " - " + g.label.replace(/[\\/:*?"<>|]+/g, "_") : "") + ext, blob });
            rendered.push({ buf, label: g.label });
        }
        status.textContent = "Đang lưu file...";
        const where = await saveExportFiles(files, base);
        if (opts.importMode === "track") {
            for (const r of rendered) await importRenderedAsTrack(r.buf, base + (r.label ? " - " + r.label : "") + " (mix)", start);
        }
        const total = files.reduce((n, f) => n + f.blob.size, 0) / 1048576;
        const msg = "Đã export " + files.length + " file · " + formatTime(end - start) + " · " + total.toFixed(1) + " MB → " + where + (notes.length ? " · " + notes.join(", ") : "");
        setStatus(msg); status.textContent = msg;
        if (opts.close) setTimeout(closeExportDialog, 900);
    } catch (error) {
        console.error(error);
        status.textContent = "Export lỗi: " + (error?.message || error);
    } finally { go.disabled = false; bar.hidden = true; }
}
$("exGo").addEventListener("click", runExport);
$("exportWav").addEventListener("click", openExportDialog);

// ───────────────────────── MENU FILE ─────────────────────────
const fileMenu = $("fileMenu"), editMenu = $("editMenu"), studioMenu = $("studioMenu"), helpMenu = $("helpMenu");
const menus = [[$("menuFile"), fileMenu], [$("menuEdit"), editMenu], [$("menuStudio"), studioMenu], [$("menuHelp"), helpMenu]];
const closeMenus = () => menus.forEach(([, m]) => { m.hidden = true; });
menus.forEach(([btn, menu]) => btn.addEventListener("click", e => {
    e.stopPropagation(); const was = !menu.hidden; closeMenus();
    if (was) return;
    if (menu === editMenu) ["undoButton", "redoButton"].forEach(id => editMenu.querySelector('[data-btn="' + id + '"]').classList.toggle("disabled", $(id).disabled));
    menu.hidden = false;
    const r = btn.getBoundingClientRect();
    menu.style.top = Math.round(r.bottom) + "px";
    menu.style.left = Math.max(2, Math.min(r.left, innerWidth - menu.offsetWidth - 4)) + "px";
    menu.style.maxHeight = (innerHeight - r.bottom - 8) + "px";
}));
document.addEventListener("click", closeMenus);
function openLowerPanel(id) {
    document.querySelector('.lower-tab[data-panel="' + id + '"]')?.click();
    $("lowerZone").classList.remove("collapsed");
}
[studioMenu, helpMenu].forEach(m => m.addEventListener("click", e => { const it = e.target.closest("[data-open]"); if (it) openLowerPanel(it.dataset.open); }));
editMenu.addEventListener("click", e => {
    const item = e.target.closest("[data-btn]");
    if (!item || item.classList.contains("disabled")) return;
    $(item.dataset.btn).click();
});
fileMenu.addEventListener("click", e => {
    const action = e.target.closest("[data-act]")?.dataset.act;
    if (!action) return;
    ({ import: importAudio, save: saveProjectToBrowser, open: openSavedProject, mixdown: openExportDialog,
       project: exportProjectFile, importproj: () => $("importProject").click() }[action] || (() => {}))();
});

// ───────────────────────── RULER / TIMELINE ─────────────────────────
function updateTimelineWidth() {
    const width = Math.max(MIN_TIMELINE_WIDTH, Math.ceil((projectEnd() + 30) * pixelsPerSecond), timelineElement.clientWidth);
    if (timelineContent.dataset.w !== String(width)) {
        timelineContent.style.width = width + "px";
        timelineContent.dataset.w = String(width);
        renderRuler();
    }
}

function renderTimeRuler(width) {
    const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const major = steps.find(v => v * pixelsPerSecond >= 80) || 3600;
    const minorDiv = [0.02, 0.2, 2, 20].includes(major) || major === 0.01 ? 4 : (major === 15 || major === 30 || major === 120 ? 3 : 5);
    const minor = major / minorDiv;
    const majorW = major * pixelsPerSecond;
    timelineContent.style.setProperty("--bar-w", majorW + "px");
    timelineContent.style.setProperty("--beat-w", (minor * pixelsPerSecond >= 8 ? minor * pixelsPerSecond : majorW) + "px");
    rulerElement.style.width = width + "px";
    const decimals = major >= 1 ? 0 : major >= 0.1 ? 1 : 2;
    const frag = document.createDocumentFragment();
    const total = Math.ceil(width / pixelsPerSecond / major);
    for (let i = 0; i <= total; i++) {
        const t = i * major;
        const mark = document.createElement("div");
        mark.className = "ruler-mark";
        mark.style.left = (t * pixelsPerSecond) + "px";
        const mm = Math.floor(t / 60), ss = t - mm * 60;
        mark.textContent = t >= 3600 ? Math.floor(t / 3600) + ":" + String(Math.floor(t % 3600 / 60)).padStart(2, "0") + ":" + String(Math.floor(ss)).padStart(2, "0")
            : mm + ":" + (decimals ? ss.toFixed(decimals).padStart(decimals + 3, "0") : String(Math.round(ss)).padStart(2, "0"));
        frag.appendChild(mark);
        if (minor * pixelsPerSecond >= 8) for (let k = 1; k < minorDiv; k++) {
            const tick = document.createElement("div"); tick.className = "ruler-mark beat";
            tick.style.left = ((t + k * minor) * pixelsPerSecond) + "px"; frag.appendChild(tick);
        }
    }
    rulerElement.appendChild(frag);
    drawLocators();
}
function updateGridButton() {
    const snapOn = $("snapToggle").checked;
    const txt = !snapOn ? "Snap off" : (timeMode ? $("snapTime").selectedOptions[0].textContent.replace(" giây", " s") : $("snapValue").selectedOptions[0].textContent.replace("Beat ", ""));
    $("gridButton").innerHTML = (timeMode ? "⏱ " : "♩ ") + txt + " <i>▾</i>";
}
function applyTimeMode() {
    document.body.classList.toggle("time-mode", timeMode);
    $("snapValue").hidden = timeMode; $("snapTime").hidden = !timeMode;
    $("timeModeToggle").textContent = timeMode ? "⏱ Time" : "♩ Bars"; updateGridButton();
    $("timeModeToggle").title = timeMode ? "Đang hiển thị theo thời gian (phút:giây). Bấm để chuyển sang Bar/Beat." : "Đang hiển thị theo nhịp (Bar/Beat). Bấm để chuyển sang thời gian.";
    try { localStorage.setItem("cws.timeMode", timeMode ? "1" : "0"); } catch (_) {}
}
function renderRuler() {
    rulerElement.innerHTML = "";
    const width = parseFloat(timelineContent.style.width) || MIN_TIMELINE_WIDTH;
    if (timeMode) { renderTimeRuler(width); return; }
    const barW = secondsPerBar() * pixelsPerSecond;
    const beatW = beatSeconds() * pixelsPerSecond;
    timelineContent.style.setProperty("--bar-w", barW + "px");
    timelineContent.style.setProperty("--beat-w", (beatW >= 10 ? beatW : barW) + "px");
    rulerElement.style.width = width + "px";
    const labelStep = Math.max(1, Math.ceil(46 / barW));
    const bars = Math.ceil(width / barW);
    const frag = document.createDocumentFragment();
    for (let bar = 0; bar <= bars; bar++) {
        const mark = document.createElement("div");
        mark.className = "ruler-mark";
        mark.style.left = (bar * barW) + "px";
        if (bar % labelStep === 0) mark.textContent = barW * labelStep >= 90 ? (bar + 1) + "  " + Math.floor(bar * secondsPerBar() / 60) + ":" + String(Math.floor(bar * secondsPerBar() % 60)).padStart(2, "0") : String(bar + 1);
        else mark.classList.add("beat");
        frag.appendChild(mark);
        if (beatW >= 14) {
            for (let b = 1; b < beatsPerBar(); b++) {
                const tick = document.createElement("div");
                tick.className = "ruler-mark beat";
                tick.style.left = (bar * barW + b * beatW) + "px";
                frag.appendChild(tick);
            }
        }
    }
    if (pixelsPerSecond >= 150) {                      // zoom gần: thêm vạch giây/phần giây để canh chính xác
        const step = [1, 0.5, 0.25, 0.1, 0.05, 0.02, 0.01].filter(v => v * pixelsPerSecond >= 64).pop() || 1;
        const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
        const count = Math.ceil(width / pixelsPerSecond / step);
        for (let i = 0; i <= count; i++) {
            const t = i * step;
            const m = document.createElement("div");
            m.className = "ruler-mark sec";
            m.style.left = (t * pixelsPerSecond) + "px";
            m.textContent = Math.floor(t / 60) + ":" + (t % 60).toFixed(decimals).padStart(decimals ? decimals + 3 : 2, "0");
            frag.appendChild(m);
        }
    }
    rulerElement.appendChild(frag);
    drawLocators();
}

function refreshArrangement() {
    updateTimelineWidth();
    renderRuler();
    tracks.forEach(track => track.clips.forEach(updateClipDisplay));
    drawRangeOverlays();
    updatePlayhead();
}

timelineElement.addEventListener("scroll", () => {
    rulerElement.style.transform = `translateX(${-timelineElement.scrollLeft}px)`;
    tracksElement.scrollTop = timelineElement.scrollTop;
    redrawAllWaveforms();
});
function updateRulerScroll() { rulerElement.style.transform = `translateX(${-timelineElement.scrollLeft}px)`; }
$("trackPanel")?.addEventListener("wheel", event => { timelineElement.scrollTop += event.deltaY; event.preventDefault(); }, { passive: false });
window.addEventListener("resize", () => { updateTimelineWidth(); redrawAllWaveforms(); });

// Zoom bằng phím: giữ nguyên điểm quanh Playhead nếu nó đang trong khung nhìn
function zoomKey(factor) {
    const x = playPosition * pixelsPerSecond - timelineElement.scrollLeft;
    const rect = timelineElement.getBoundingClientRect();
    updateZoom(pixelsPerSecond * factor, x >= 0 && x <= timelineElement.clientWidth ? rect.left + x : undefined);
}
// Ctrl+← / Ctrl+→: nhảy tới mép clip trước / sau Playhead (tiện để cắt chính xác)
function jumpToEdge(dir) {
    const edges = [0];
    allClips().forEach(c => { edges.push(c.start, c.start + c.duration); });
    markers.forEach(m => edges.push(m.t));
    const eps = 0.001;
    const list = edges.filter(t => dir > 0 ? t > playPosition + eps : t < playPosition - eps).sort((a, b) => a - b);
    if (!list.length) { setStatus(dir > 0 ? "Không còn mép clip phía sau." : "Đã ở đầu dự án."); return; }
    seekTo(dir > 0 ? list[0] : list[list.length - 1]);
    followPlayhead();
}

// Click / kéo trên ruler để đặt Playhead
rulerElement.parentElement.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.target.closest("#ruler")) return;
    event.preventDefault();
    const host = event.currentTarget;
    const handle = event.target.closest(".loc-handle");
    if (handle) { dragLocator(handle.dataset.loc, event, host); return; }
    const mk = event.target.closest(".mk-el");
    if (mk) { const m = markers.find(x => x.id === Number(mk.dataset.mk)); if (m) { seekTo(m.t); followPlayhead(); } return; }
    host.setPointerCapture?.(event.pointerId);
    seekTo(snapTime(timeFromClientX(event.clientX)));
    const move = e => { const p = snapTime(timeFromClientX(e.clientX)); if (isPlaying) restartPlayback(p); else { playPosition = p; updatePlayhead(); updateTransport(); } };
    const done = () => {
        host.removeEventListener("pointermove", move);
        host.removeEventListener("pointerup", done);
        host.removeEventListener("pointercancel", done);
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerup", done);
    host.addEventListener("pointercancel", done);
});

// ───────────────────────── INSPECTOR ─────────────────────────
function startInlineRename(track) {
    const strong = track.element.querySelector("strong");
    if (!strong || strong.querySelector("input")) return;
    const inp = document.createElement("input"); inp.className = "track-rename"; inp.value = track.name; inp.maxLength = 40;
    strong.textContent = ""; strong.appendChild(inp); inp.focus(); inp.select();
    let done = false;
    const finish = ok => {
        if (done) return; done = true;
        const v = inp.value.trim();
        if (ok && v && v !== track.name) {
            track.name = v;
            if (selectedTrack === track) { $("trackNameInput").value = v; $("inspectorTrack").textContent = v; }
            renderMixer();
        }
        strong.textContent = track.name;
    };
    inp.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); });
    inp.addEventListener("blur", () => finish(true));
    ["pointerdown", "click", "dblclick"].forEach(t => inp.addEventListener(t, e => e.stopPropagation()));
}
$("trackNameInput").addEventListener("change", event => {
    if (!selectedTrack) return;
    const newName = event.target.value.trim();
    if (!newName) return;
    selectedTrack.name = newName;
    selectedTrack.element.querySelector("strong").textContent = newName;
    $("inspectorTrack").textContent = newName;
    renderMixer();
    setStatus("Track Renamed");
});
$("panInput").addEventListener("input", event => {
    if (!selectedTrack) return;
    selectedTrack.pan = Number(event.target.value) / 100;
    refreshChannelAudio();
});
function toggleSelectedTrack(property) {
    if (!selectedTrack) return;
    selectedTrack[property] = !selectedTrack[property];
    syncTrackControls(selectedTrack);
    refreshChannelAudio();
    renderMixer();
}
function setTrackMono(mono) {
    if (!selectedTrack) return;
    selectedTrack.mono = mono;
    selectedTrack.element.querySelector("small").textContent = selectedTrack.type === "Audio" ? (mono ? "Audio · Mono" : "Audio · Stereo") : "MIDI Instrument";
    refreshChannelAudio(); renderMixer(); updateInspectorButtons();
    setStatus(selectedTrack.name + (mono ? " → Mono" : " → Stereo"));
}
function updateInspectorButtons() {
    if (typeof updateEqButtons === "function") updateEqButtons();
    $("chStereo").classList.toggle("active", !selectedTrack?.mono);
    $("chMono").classList.toggle("active", !!selectedTrack?.mono);
    $("inspectorMute").classList.toggle("active", !!selectedTrack?.muted);
    $("inspectorSolo").classList.toggle("active", !!selectedTrack?.solo);
    $("inspectorRecord").classList.toggle("record-active", !!selectedTrack?.armed);
}
$("chStereo").addEventListener("click", () => setTrackMono(false));
$("chMono").addEventListener("click", () => setTrackMono(true));
$("inspectorMute").addEventListener("click", () => { toggleSelectedTrack("muted"); updateInspectorButtons(); });
$("inspectorSolo").addEventListener("click", () => { toggleSelectedTrack("solo"); updateInspectorButtons(); });
$("inspectorRecord").addEventListener("click", () => { toggleSelectedTrack("armed"); updateInspectorButtons(); });

function removeSelectedTrack() {
    const t = selectedTrack;
    if (!t) return;
    if (t.clips.length && !confirm("Xoá track \"" + t.name + "\" cùng " + t.clips.length + " clip? (Không hoàn tác được)")) return;
    if (isPlaying) stopAudio(false);
    t.element.remove(); t.lane.remove();
    tracks = tracks.filter(x => x !== t);
    selectedClips = new Set([...selectedClips].filter(c => c.track !== t)); selectedClip = null;
    undoStack = []; redoStack = []; updateHistoryButtons(); projectDirty = true;
    if (!tracks.length) addTrack("Audio"); else selectTrack(tracks[0]);
    drawRangeOverlays(); updateSelectionStatus(); afterEdit();
    setStatus("Đã xoá track");
}
$("removeTrack").addEventListener("click", removeSelectedTrack);
function zoomFitAll() {
    const end = projectEnd();
    if (end > 0) { updateZoom((timelineElement.clientWidth - 60) / end); timelineElement.scrollLeft = 0; }
}

// ───────────────────────── LOWER ZONE ─────────────────────────
document.querySelectorAll(".lower-tab").forEach(tab => {
    tab.addEventListener("click", () => {
        document.querySelectorAll(".lower-tab").forEach(item => item.classList.remove("active"));
        document.querySelectorAll(".lower-panel").forEach(panel => panel.classList.remove("active"));
        tab.classList.add("active");
        $(tab.dataset.panel).classList.add("active");
    });
});
const syncLowerBtn = () => {};
$("toggleLowerZone").addEventListener("click", () => { $("lowerZone").classList.toggle("collapsed"); syncLowerBtn(); });
new MutationObserver(syncLowerBtn).observe($("lowerZone"), { attributes: true, attributeFilter: ["class"] }); syncLowerBtn();

// ───────────────────────── ĐƯỜNG CĂN DỌC CHO CÔNG CỤ CẮT ─────────────────────────
const splitGuide = document.createElement("div");
splitGuide.id = "splitGuide"; splitGuide.innerHTML = "<span></span>";
timelineContent.appendChild(splitGuide);
function updateSplitGuide(event) {
    if (activeTool !== "split" || (event.pointerType === "touch" && event.type !== "pointerdown")) { splitGuide.style.display = "none"; return; }
    const rect = timelineElement.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) { splitGuide.style.display = "none"; return; }
    const t = snapTime(timeFromClientX(event.clientX));
    splitGuide.style.display = "block";
    splitGuide.style.left = (t * pixelsPerSecond) + "px";
    splitGuide.firstChild.textContent = formatTime(t);
}
timelineElement.addEventListener("pointermove", updateSplitGuide);
timelineElement.addEventListener("pointerdown", updateSplitGuide);
timelineElement.addEventListener("pointerleave", () => { splitGuide.style.display = "none"; });
timelineElement.addEventListener("scroll", () => { splitGuide.style.display = "none"; });

// ───────────────────────── TOOLS ─────────────────────────
function setActiveTool(tool) {
    activeTool = tool;
    if (typeof splitGuide !== "undefined") splitGuide.style.display = "none";
    document.querySelectorAll(".tool[data-tool]").forEach(button => button.classList.toggle("active", button.dataset.tool === tool));
    document.body.dataset.tool = tool;
    const labels = {
        select: "Object Selection — kéo clip để di chuyển, kéo mép để trim",
        range: "Range Selection — kéo trên timeline để chọn đoạn",
        split: "Split Tool — click vào clip để cắt",
        mute: "Mute Tool — click vào clip để tắt/bật tiếng",
        erase: "Erase Tool — click vào clip để xoá"
    };
    setStatus(labels[tool]);
}
document.querySelectorAll(".tool[data-tool]").forEach(button =>
    button.addEventListener("click", () => setActiveTool(button.dataset.tool)));

// ───────────────────────── KEYBOARD ─────────────────────────
document.addEventListener("keydown", event => {
    if (!$("exportDialog").hidden) { if (event.key === "Escape") closeExportDialog(); return; }
    const tag = (event.target?.tagName || "").toLowerCase();
    if (["input", "textarea", "select"].includes(tag) || event.target?.isContentEditable) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();

    if (mod) {
        if (key === "e" && event.shiftKey) { event.preventDefault(); openExportDialog(); return; }
        if (key === "z") { event.preventDefault(); event.shiftKey ? redoEdit() : undoEdit(); }
        else if (key === "y") { event.preventDefault(); redoEdit(); }
        else if (key === "d") { event.preventDefault(); duplicateClip(); }
        else if (key === "a") { event.preventDefault(); setSelection(allClips()); }
        else if (key === "s") { event.preventDefault(); saveProjectToBrowser(); }
        else if (key === "arrowleft" || key === "arrowright") { event.preventDefault(); jumpToEdge(key === "arrowright" ? 1 : -1); }
        else if (key === "c") { copyClips(); }
        else if (key === "v") { event.preventDefault(); pasteClips(); }
        return;
    }
    if (event.code === "Space") {
        event.preventDefault();
        if (isPlaying) pauseAudio(); else playAudio();
    } else if (key === "delete" || key === "backspace") {
        event.preventDefault();
        if (selectedClips.size) deleteClip();
        else if (hasRange()) deleteRange(event.shiftKey);
    } else if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown") && selectedClips.size) {
        event.preventDefault(); adjustGain(event.key === "ArrowUp" ? 1 : -1);
    } else if (key === "x") {
        event.preventDefault(); cutAtPlayhead();
    } else if (key === "s") {
        event.preventDefault(); toggleSelectedTrack("solo"); updateInspectorButtons();   // S = Solo như Cubase
    } else if (key === "arrowleft" || key === "arrowright") {
        event.preventDefault();
        const step = (event.shiftKey ? 1 : 0.1) * (key === "arrowleft" ? -1 : 1);
        seekTo(playPosition + step);
    } else if (key === "g" || key === "h") {
        event.preventDefault();
        if (event.shiftKey) {                         // Shift+G / Shift+H: thu / phóng theo chiều dọc (độ cao track)
            const cur = (selectedTrack && selectedTrack.height) || trackHeight;
            const v = $("verticalZoom"); v.value = Math.max(64, Math.min(260, cur + (key === "h" ? 16 : -16)));
            v.dispatchEvent(new Event("input"));
        } else zoomKey(key === "h" ? 1.25 : 1 / 1.25);  // H phóng to, G thu nhỏ
    } else if (key === "=" || key === "+") { event.preventDefault(); zoomKey(1.25);
    } else if (key === "-") { event.preventDefault(); zoomKey(1 / 1.25);
    } else if (key === "f") { zoomFitAll();
    } else if (key === "j") { $("snapToggle").checked = !$("snapToggle").checked; $("snapToggle").dispatchEvent(new Event("change"));
    } else if (key === "l") { $("loopToggle").checked = !$("loopToggle").checked; setStatus("Loop L–R " + ($("loopToggle").checked ? "On" : "Off"));
    } else if (key === "m") { toggleMuteSelected();
    } else if (key === "enter") { stopAudio(true);
    } else if (key === "end") { seekTo(projectEnd());
    } else if (key === "insert") { event.preventDefault(); addMarker();
    } else if (key === "[" || key === "]") { event.preventDefault(); jumpMarker(key === "]" ? 1 : -1);
    } else if (key === "f3") { event.preventDefault(); const z = $("lowerZone"); if (z.classList.contains("collapsed") || !$("mixPanel").classList.contains("active")) openLowerPanel("mixPanel"); else z.classList.add("collapsed");
    } else if (key === "?" || key === "f1") { event.preventDefault(); openLowerPanel("midiPanel");
    } else if (key === "p") {
        locatorsFromSelection();
    } else if (key === "home") {
        seekTo(0); timelineElement.scrollLeft = 0;
    } else if (key === "escape") {
        selectClip(null); clearRange();
    } else if (["1", "2", "3", "4", "5"].includes(key)) {
        setActiveTool({ "1": "select", "2": "range", "3": "split", "4": "mute", "5": "erase" }[key]);
    }
});
// Tránh việc Space kích hoạt lại nút vừa bấm
document.addEventListener("click", event => { event.target.closest?.("button")?.blur(); });

// ───────────────────────── BUTTONS ─────────────────────────
$("addAudio").addEventListener("click", () => {
    const track = addTrack("Audio");
    track.name = "Vocal " + track.id;
    track.element.querySelector("strong").textContent = track.name;
    selectTrack(track); renderMixer();
});
$("addBeat").addEventListener("click", () => {
    const track = addTrack("Audio");
    track.name = "Audio " + track.id;
    track.element.querySelector("strong").textContent = track.name;
    selectTrack(track); renderMixer();
    setStatus("Track mới — bấm Import Audio để thêm nhạc");
});
$("importButton").addEventListener("click", importAudio);
$("undoButton").addEventListener("click", undoEdit);
$("redoButton").addEventListener("click", redoEdit);
$("quickCutButton").addEventListener("click", cutAtPlayhead);
$("splitRangeButton").addEventListener("click", splitRange);
$("deleteRangeButton").addEventListener("click", () => deleteRange(false));
$("rippleRangeButton").addEventListener("click", () => deleteRange(true));
$("fadeInButton").addEventListener("click", () => setSelectedFade("fadeIn"));
$("fadeOutButton").addEventListener("click", () => setSelectedFade("fadeOut"));
$("crossfadeButton").addEventListener("click", crossfadeSelected);
$("duplicateButton").addEventListener("click", duplicateClip);
$("deleteButton").addEventListener("click", deleteClip);
updateHistoryButtons();

$("playButton").addEventListener("click", playAudio);
$("stopButton").addEventListener("click", () => stopAudio(true));
$("pauseButton").addEventListener("click", pauseAudio);
$("goStart").addEventListener("click", () => { seekTo(0); timelineElement.scrollLeft = 0; });

async function startVocalRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
        alert("Trình duyệt chưa hỗ trợ thu âm. Hãy dùng Chrome/Edge mới và mở bằng HTTPS hoặc localhost.");
        return;
    }
    if (!selectedTrack || selectedTrack.type !== "Audio") {
        selectedTrack = addTrack("Audio");
    }
    try {
        setStatus("Đang xin quyền microphone...");
        micStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            video: false
        });
        const mimeCandidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
        const mimeType = mimeCandidates.find(type => MediaRecorder.isTypeSupported(type)) || "";
        mediaRecorder = new MediaRecorder(micStream, mimeType ? { mimeType } : undefined);
        recordedChunks = [];
        recordingTrack = selectedTrack;
        recordingStartPosition = playPosition;
        recordingTrack.armed = true;
        syncTrackControls(recordingTrack);
        updateInspectorButtons();
        mediaRecorder.addEventListener("dataavailable", event => {
            if (event.data && event.data.size) recordedChunks.push(event.data);
        });
        mediaRecorder.addEventListener("stop", finishVocalRecording, { once: true });
        mediaRecorder.start(250);
        isRecording = true;
        $("recordButton").classList.add("recording-now");
        $("recordButton").textContent = "■";
        $("recordingStatus").textContent = "● ĐANG THU";
        $("recordingStatus").classList.add("recording-live");
        setStatus("Đang thu vocal vào " + recordingTrack.name + " — nhấn Stop để kết thúc");
        // Nếu có beat/nhạc nền, chạy từ vị trí playhead để hát theo.
        if (tracks.some(track => track.clips.length)) {
            try { await playAudio(); } catch (error) { console.warn(error); }
        }
    } catch (error) {
        console.error(error);
        $("recordingStatus").textContent = "MIC: Lỗi kết nối";
        setStatus("Không truy cập được microphone");
        alert("Không mở được microphone. Hãy cấp quyền Microphone cho trình duyệt và dùng HTTPS/localhost. Chi tiết: " + error.message);
        if (micStream) micStream.getTracks().forEach(track => track.stop());
        micStream = null;
    }
}

async function finishVocalRecording() {
    try {
        const blob = new Blob(recordedChunks, { type: mediaRecorder?.mimeType || "audio/webm" });
        if (blob.size > 0 && recordingTrack) {
            const arrayBuffer = await blob.arrayBuffer();
            const sourceBytes = arrayBuffer.slice(0);
            const buffer = await getAudioContext().decodeAudioData(arrayBuffer.slice(0));
            const clip = {
                id: makeId(),
                name: "Vocal Take " + new Date().toLocaleTimeString(),
                buffer,
                sourceBytes,
                assetId: makeId(),
                start: Math.max(0, recordingStartPosition),
                sourceOffset: 0,
                duration: buffer.duration,
                track: recordingTrack,
                element: null
            };
            recordingTrack.clips.push(clip);
            renderClip(clip);
            selectClip(clip);
            afterEdit();
            setStatus("Đã thu xong vocal — " + formatTime(buffer.duration));
        }
    } catch (error) {
        console.error(error);
        alert("Đã thu nhưng không giải mã được file âm thanh trên trình duyệt này: " + error.message);
    } finally {
        if (micStream) micStream.getTracks().forEach(track => track.stop());
        micStream = null;
        mediaRecorder = null;
        recordedChunks = [];
        isRecording = false;
        if (recordingTrack) {
            recordingTrack.armed = false;
            syncTrackControls(recordingTrack);
        }
        $("recordButton").classList.remove("recording-now");
        $("recordButton").textContent = "●";
        $("recordingStatus").textContent = "MIC: Sẵn sàng";
        $("recordingStatus").classList.remove("recording-live");
        renderMixer();
    }
}

async function stopVocalRecording() {
    if (!isRecording || !mediaRecorder) return;
    if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
    if (isPlaying) stopAudio(false);
    $("recordingStatus").textContent = "Đang hoàn tất take...";
    $("recordButton").disabled = true;
    // finishVocalRecording is fired by MediaRecorder's stop event.
    setTimeout(() => { $("recordButton").disabled = false; }, 1000);
}

$("recordButton").addEventListener("click", () => {
    if (isRecording) stopVocalRecording();
    else startVocalRecording();
});

// TEMPO / SIGNATURE
$("tempoInput").addEventListener("change", () => { refreshArrangement(); setStatus("Tempo: " + tempo() + " BPM"); });
$("signatureInput").addEventListener("change", () => { refreshArrangement(); setStatus("Time Signature Changed"); });
$("snapToggle").addEventListener("change", () => { setStatus($("snapToggle").checked ? "Snap On" : "Snap Off"); updateGridButton(); });
$("snapTime").addEventListener("change", updateGridButton);
$("gridButton").addEventListener("click", e => {
    e.stopPropagation(); const pop = $("gridPop"), was = !pop.hidden;
    pop.hidden = was; if (was) return;
    const r = $("gridButton").getBoundingClientRect();
    pop.style.top = Math.round(r.bottom + 3) + "px"; pop.style.left = Math.max(4, Math.min(r.left, innerWidth - pop.offsetWidth - 6)) + "px";
});
$("gridPop").addEventListener("click", e => e.stopPropagation());
document.addEventListener("click", e => { if (e.target.closest && e.target.closest("#tpPanel, #gamePad")) return; $("gridPop").hidden = true; });   // bấm trên bàn chuột ảo không được đóng popover
updateGridButton();
$("snapValue").addEventListener("change", () => setStatus("Snap: " + $("snapValue").selectedOptions[0].textContent));

// ZOOM (giữ nguyên thời điểm đang ở giữa màn hình)
function updateZoom(value, anchorClientX) {
    const rect = timelineElement.getBoundingClientRect();
    const anchorX = anchorClientX !== undefined ? anchorClientX - rect.left : timelineElement.clientWidth / 2;
    const anchorTime = (anchorX + timelineElement.scrollLeft) / pixelsPerSecond;
    pixelsPerSecond = Math.max(MIN_PPS, Math.min(MAX_PPS, value));
    timelineContent.dataset.w = "";
    refreshArrangement();
    timelineElement.scrollLeft = Math.max(0, anchorTime * pixelsPerSecond - anchorX);
    updateRulerScroll();
    redrawAllWaveforms();
    $("zoomLabel").textContent = fmtPps(pixelsPerSecond);
    setStatus("Zoom: " + fmtPps(pixelsPerSecond));
}
$("zoomIn").addEventListener("click", () => updateZoom(pixelsPerSecond * 1.25));
$("zoomOut").addEventListener("click", () => updateZoom(pixelsPerSecond / 1.25));
timelineElement.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    updateZoom(pixelsPerSecond * (event.deltaY < 0 ? 1.15 : 1 / 1.15), event.clientX);
}, { passive: false });
$("verticalZoom").addEventListener("input", event => {
    trackHeight = Number(event.target.value);
    tracks.forEach(track => {
        track.height = trackHeight;
        track.element.style.height = trackHeight + "px";
        track.lane.style.height = trackHeight + "px";
    });
});

// ───────────────────────── PROJECT SAVE / LOAD ─────────────────────────
function openProjectDB() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("Trình duyệt không hỗ trợ IndexedDB."));
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(PROJECT_STORE)) db.createObjectStore(PROJECT_STORE, { keyPath: "id" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("Không mở được kho dự án."));
    });
}
function bytesToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(binary);
}
function base64ToArrayBuffer(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
}
function buildProjectData() {
    const assets = {};
    const savedTracks = tracks.map(track => ({
        id: track.id, type: track.type, name: track.name,
        muted: track.muted, solo: track.solo, armed: track.armed, mono: !!track.mono, eq: track.eq, sendSlots: track.sendSlots, sendsOn: track.sendsOn !== false, inserts: { on: track.inserts?.on !== false, slots: (track.inserts?.slots || []).map(sl => sl ? { type: sl.type, on: sl.on !== false, params: sl.params } : null) },
        volume: track.volume, pan: track.pan, color: track.color, height: track.height || trackHeight,
        clips: track.clips.map(clip => {
            if (clip.sourceBytes && clip.assetId && !assets[clip.assetId]) {
                assets[clip.assetId] = { name: clip.name, data: bytesToBase64(clip.sourceBytes) };
            }
            return { id: clip.id, name: clip.name, assetId: clip.assetId || null,
                start: clip.start, sourceOffset: clip.sourceOffset, duration: clip.duration,
                fadeIn: clip.fadeIn || 0, fadeOut: clip.fadeOut || 0, muted: !!clip.muted, gain: clip.gain ?? 1 };
        })
    }));
    return {
        format: "cubase-web-studio-project", version: 2,
        name: ($("projectName").value || "Untitled Project").trim(),
        savedAt: new Date().toISOString(),
        settings: { tempo: tempo(), signature: beatsPerBar(), snapEnabled: $("snapToggle").checked,
            snapValue: $("snapValue").value, snapTime: $("snapTime").value, pixelsPerSecond, trackHeight, playPosition, masterVolume,
            locators: locators.auto ? null : { left: locators.left, right: locators.right },
            markers: markers.map(m => ({ t: m.t, name: m.name })), fxReverb: JSON.parse(JSON.stringify(fxReverb)) },
        tracks: savedTracks, assets
    };
}
async function saveProjectToBrowser() {
    let db;
    try {
        setStatus("Saving project...");
        const project = buildProjectData();
        if (!currentProjectId) currentProjectId = makeId();
        project.id = currentProjectId;
        db = await openProjectDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(PROJECT_STORE, "readwrite");
            tx.objectStore(PROJECT_STORE).put(project);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error("Lưu dự án thất bại."));
            tx.onabort = () => reject(tx.error || new Error("Đã hủy lưu dự án."));
        });
        projectDirty = false; setStatus("Project saved in this browser");
    } catch (error) {
        console.error(error); setStatus("Save failed"); alert("Không lưu được dự án: " + error.message);
    } finally { if (db) db.close(); }
}
async function listSavedProjects() {
    const db = await openProjectDB();
    try {
        return await new Promise((resolve, reject) => {
            const request = db.transaction(PROJECT_STORE, "readonly").objectStore(PROJECT_STORE).getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    } finally { db.close(); }
}
async function openSavedProject() {
    try {
        const projects = (await listSavedProjects()).sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
        if (!projects.length) { alert("Chưa có dự án lưu trong trình duyệt này. Dùng Export để tạo file dự phòng."); return; }
        const choices = projects.map((p, i) => `${i + 1}. ${p.name} — ${new Date(p.savedAt).toLocaleString()}`).join("\n");
        const answer = prompt("Nhập số thứ tự dự án muốn mở:\n\n" + choices, "1");
        if (answer === null) return;
        const index = Number(answer) - 1;
        if (!Number.isInteger(index) || index < 0 || index >= projects.length) { alert("Số thứ tự không hợp lệ."); return; }
        await restoreProject(projects[index]);
    } catch (error) { console.error(error); alert("Không mở được dự án: " + error.message); }
}
async function restoreProject(project) {
    if (!project || project.format !== "cubase-web-studio-project") throw new Error("File không phải dự án Cubase Web Studio hợp lệ.");
    stopAudio(true);
    const context = getAudioContext();
    try { await context.resume(); } catch (_) {}
    const decodedAssets = new Map();
    for (const [assetId, asset] of Object.entries(project.assets || {})) {
        const bytes = base64ToArrayBuffer(asset.data);
        decodedAssets.set(assetId, { buffer: await decodeBuffer(context, bytes.slice(0)), sourceBytes: bytes });
    }

    tracks = []; selectedTrack = null; selectedClip = null; selectedClips.clear(); trackCounter = 0;
    undoStack = []; redoStack = []; rangeSelection = null; updateHistoryButtons();
    tracksElement.innerHTML = ""; lanesElement.innerHTML = "";
    const settings = project.settings || {};
    $("tempoInput").value = settings.tempo || 120;
    $("signatureInput").value = String(settings.signature || 4);
    $("snapToggle").checked = settings.snapEnabled !== false;
    // Dự án cũ (v1) lưu snap theo tỉ lệ ô nhịp, dự án mới lưu theo phách
    let snapValue = settings.snapValue || "1";
    if ((project.version || 1) < 2 && snapValue !== "bar") snapValue = String(Number(snapValue) * (Number(settings.signature) || 4));
    const options = [...$("snapValue").options].map(o => o.value);
    if (!options.includes(snapValue)) {
        const n = Number(snapValue);
        snapValue = options.filter(v => v !== "bar").reduce((best, v) => Math.abs(Number(v) - n) < Math.abs(Number(best) - n) ? v : best, "1");
    }
    $("snapValue").value = snapValue;
    if (settings.snapTime && [...$("snapTime").options].some(o => o.value === settings.snapTime)) $("snapTime").value = settings.snapTime;
    pixelsPerSecond = Math.max(MIN_PPS, Math.min(MAX_PPS, Number(settings.pixelsPerSecond) || 80));
    trackHeight = Math.max(64, Math.min(260, Number(settings.trackHeight) || 104));
    masterVolume = Number.isFinite(settings.masterVolume) ? settings.masterVolume : 1;
    if (masterGainNode) masterGainNode.gain.value = masterVolume;
    $("verticalZoom").value = trackHeight;
    $("zoomLabel").textContent = fmtPps(pixelsPerSecond);
    $("projectName").value = project.name || "Untitled Project";

    for (const savedTrack of (project.tracks || [])) {
        const track = addTrack(savedTrack.type === "MIDI" ? "MIDI" : "Audio");
        track.id = Number(savedTrack.id) || track.id;
        trackCounter = Math.max(trackCounter, track.id);
        track.name = savedTrack.name || track.name;
        track.muted = !!savedTrack.muted; track.solo = !!savedTrack.solo; track.armed = !!savedTrack.armed; track.sendSlots = makeSendSlots();
        if (Array.isArray(savedTrack.sendSlots)) savedTrack.sendSlots.slice(0, SEND_SLOTS).forEach((sl, i) => { track.sendSlots[i] = { dest: SEND_DESTS[sl.dest] ? sl.dest : "", level: Math.max(0, Math.min(1, Number(sl.level) || 0)), on: sl.on !== false }; });
        else if (savedTrack.sends && Number(savedTrack.sends.delay) > 0) track.sendSlots[0] = { dest: "delay", level: Math.min(1, Number(savedTrack.sends.delay)), on: true };   // dự án cũ (Reverb đã bỏ)
        track.sendsOn = savedTrack.sendsOn !== false; track.inserts = { on: (savedTrack.inserts ? savedTrack.inserts.on : savedTrack.insertsOn) !== false, slots: makeInsertSlots() };
        (savedTrack.inserts?.slots || []).slice(0, INSERT_SLOTS).forEach((sl, i) => {
            if (sl && INSERT_FX[sl.type]) track.inserts.slots[i] = { type: sl.type, on: sl.on !== false, params: (INSERT_FX[sl.type].normalize || pitchNormalize)(Object.assign(INSERT_FX[sl.type].defaults(), sl.params || {})) };
        });
        track.mono = !!savedTrack.mono; if (savedTrack.eq && Array.isArray(savedTrack.eq.bands) && savedTrack.eq.bands.length === 4) track.eq = { on: savedTrack.eq.on !== false, bands: savedTrack.eq.bands.map((b, i) => ({ type: makeEq().bands[i].type, f: Math.max(20, Math.min(20000, Number(b.f) || 1000)), g: Math.max(-18, Math.min(18, Number(b.g) || 0)), q: Math.max(0.1, Math.min(10, Number(b.q) || 1)) })) }; if (track.mono) track.element.querySelector("small").textContent = "Audio · Mono";
        track.volume = Number.isFinite(savedTrack.volume) ? savedTrack.volume : 1;
        track.pan = Number.isFinite(savedTrack.pan) ? savedTrack.pan : 0;
        if (/^#[0-9a-f]{6}$/i.test(savedTrack.color || "")) { track.color = savedTrack.color; track.element.style.setProperty("--tc", track.color); }
        track.height = Math.max(64, Math.min(260, Number(savedTrack.height) || trackHeight));
        track.element.style.height = track.height + "px"; track.lane.style.height = track.height + "px";
        track.element.querySelector("strong").textContent = track.name;
        syncTrackControls(track);
        for (const savedClip of (savedTrack.clips || [])) {
            const asset = decodedAssets.get(savedClip.assetId);
            if (!asset) continue;
            const clip = { id: savedClip.id || makeId(), name: savedClip.name || "Audio",
                buffer: asset.buffer, sourceBytes: asset.sourceBytes, assetId: savedClip.assetId,
                start: Math.max(0, Number(savedClip.start) || 0),
                sourceOffset: Math.max(0, Number(savedClip.sourceOffset) || 0),
                duration: Math.max(MIN_CLIP_DURATION, Number(savedClip.duration) || asset.buffer.duration),
                fadeIn: Math.max(0, Number(savedClip.fadeIn) || 0), fadeOut: Math.max(0, Number(savedClip.fadeOut) || 0),
                muted: !!savedClip.muted, gain: Math.max(0, Number(savedClip.gain) || 1), track, element: null };
            clampFades(clip);
            track.clips.push(clip); renderClip(clip);
        }
    }
    if (tracks.length) selectTrack(tracks[0]);
    currentProjectId = project.id || makeId();
    playPosition = Math.max(0, Number(settings.playPosition) || 0);
    if (settings.fxReverb && typeof settings.fxReverb === "object") {
        fxReverb.on = settings.fxReverb.on !== false; fxReverb.level = rvClamp(Number(settings.fxReverb.level) || 0, 0, 2.5);
        Object.keys(fxReverb.params).forEach(k => delete fxReverb.params[k]); Object.assign(fxReverb.params, reverbDefaults(), { mix: 100 }, settings.fxReverb.params || {}); reverbNormalize(fxReverb.params);
        applyReverbSend(); fxWindows.get("fx:reverb")?.sync();
    }
    markers.length = 0; (settings.markers || []).forEach(m => { if (Number.isFinite(m.t)) markers.push({ id: ++markerSeq, t: Math.max(0, m.t), name: String(m.name || "Marker").slice(0, 40) }); });
    const sl = settings.locators;
    if (sl && Number.isFinite(sl.left) && Number.isFinite(sl.right)) { locators.auto = false; locators.left = sl.left; locators.right = sl.right; } else locators.auto = true;
    timelineContent.dataset.w = "";
    renderMixer(); refreshArrangement(); syncLocators(); updateTransport();
    setStatus("Opened project: " + (project.name || "Untitled Project"));
}
function exportProjectFile() {
    try {
        const project = buildProjectData();
        const blob = new Blob([JSON.stringify(project)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        const safeName = (project.name || "Cubase Project").replace(/[\\/:*?"<>|]+/g, "_");
        anchor.href = url; anchor.download = safeName + ".cwsp";
        document.body.appendChild(anchor); anchor.click(); anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        projectDirty = false; setStatus("Project exported");
    } catch (error) { console.error(error); alert("Không xuất được dự án: " + error.message); }
}
$("saveProject").addEventListener("click", saveProjectToBrowser);
$("openProject").addEventListener("click", openSavedProject);
$("exportProject").addEventListener("click", exportProjectFile);
$("importProject").addEventListener("click", () => $("projectFile").click());
$("projectFile").addEventListener("change", async event => {
    const file = event.target.files && event.target.files[0]; if (!file) return;
    try {
        setStatus("Importing project..."); const project = JSON.parse(await file.text());
        await restoreProject(project); currentProjectId = null;
        setStatus("Imported project — press Save to store it in this browser");
    } catch (error) { console.error(error); alert("Không thể nhập dự án: " + error.message); }
    event.target.value = "";
});

window.addEventListener("beforeunload", e => { if (projectDirty) { e.preventDefault(); e.returnValue = ""; } });


// ───────────────────────── TOUCH / TABLET ─────────────────────────
const IS_TOUCH = matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 1;
if (IS_TOUCH) document.documentElement.classList.add("touch");
const touchPoints = new Map();
let pinch = null, lastLongPress = 0;

// Một ngón kéo trên vùng trống của lane = cuộn timeline; chạm nhanh = đặt Playhead
function startTouchPan(event, onTap) {
    const sx = event.clientX, sy = event.clientY, l0 = timelineElement.scrollLeft, t0 = timelineElement.scrollTop;
    let moved = false;
    const move = e => {
        if (e.pointerId !== event.pointerId || pinch) return;
        if (!moved && Math.hypot(e.clientX - sx, e.clientY - sy) < 8) return;
        moved = true;
        timelineElement.scrollLeft = l0 - (e.clientX - sx);
        timelineElement.scrollTop = t0 - (e.clientY - sy);
    };
    const end = e => {
        if (e.pointerId !== event.pointerId) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        if (!moved && !pinch && e.type === "pointerup" && Date.now() - lastLongPress > 800) onTap();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
}

// Hai ngón: pinch để zoom ngang, kéo cả hai để cuộn
let pinchRaf = 0;
timelineElement.addEventListener("pointerdown", e => {
    // Kéo trên vùng trống (dưới các track / nền timeline) cũng cuộn được, không cần đặt tay lên track
    if (e.button === 0 && !pinch && (e.target === timelineElement || e.target === timelineContent || e.target === $("lanes")))
        startTouchPan(e, () => { selectClip(null); });
});
timelineElement.addEventListener("pointerdown", e => {
    if (e.pointerType !== "touch") return;
    touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touchPoints.size === 2) {
        const [a, b] = [...touchPoints.values()];
        dragState = null;
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, pps: pixelsPerSecond, cx: (a.x + b.x) / 2 };
        hideContextMenu();
    }
}, true);
window.addEventListener("pointermove", e => {
    if (e.pointerType !== "touch" || !touchPoints.has(e.pointerId)) return;
    touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!pinch || touchPoints.size < 2) return;
    const [a, b] = [...touchPoints.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, cx = (a.x + b.x) / 2;
    const target = pinch.pps * d / pinch.d, prevCx = pinch.cx;
    pinch.cx = cx;
    cancelAnimationFrame(pinchRaf);
    pinchRaf = requestAnimationFrame(() => {
        updateZoom(target, cx);
        timelineElement.scrollLeft -= (cx - prevCx);
    });
});
const endTouch = e => {
    if (e.pointerType !== "touch") return;
    touchPoints.delete(e.pointerId);
    if (touchPoints.size < 2) setTimeout(() => { if (touchPoints.size < 2) pinch = null; }, 120);
};
window.addEventListener("pointerup", endTouch);
window.addEventListener("pointercancel", endTouch);

// Nhấn giữ = menu chuột phải
let lpTimer = 0;
document.addEventListener("pointerdown", e => {
    if (e.pointerType !== "touch" || touchPoints.size > 1) return;
    const target = e.target;
    if (!target.closest?.(".lane, .track, #ruler") || target.closest(".trim-handle, .fade-knob, .loc-handle")) return;
    {   const mkEl = target.closest?.(".mk-el");
        if (mkEl) { const m = markers.find(x => x.id === Number(mkEl.dataset.mk)); if (m) { event.preventDefault(); showContextMenu(event.clientX + 2, event.clientY + 2, markerMenu(m)); return; } } }
    const x = e.clientX, y = e.clientY;
    clearTimeout(lpTimer);
    const cancel = ev => {
        if (ev.type === "pointermove" && Math.hypot(ev.clientX - x, ev.clientY - y) < 10) return;
        clearTimeout(lpTimer);
        window.removeEventListener("pointermove", cancel);
        window.removeEventListener("pointerup", cancel);
        window.removeEventListener("pointercancel", cancel);
    };
    window.addEventListener("pointermove", cancel);
    window.addEventListener("pointerup", cancel);
    window.addEventListener("pointercancel", cancel);
    lpTimer = setTimeout(() => {
        cancel({ type: "pointerup" });
        if (pinch) return;
        lastLongPress = Date.now();
        if (dragState && !dragState.pushed) dragState = null;
        if (navigator.vibrate) navigator.vibrate(15);
        showContextMenu(x, y, buildContextItems(target, x));
    }, 520);
}, true);

// Toàn màn hình, giữ màn hình sáng khi phát, cài như app
$("fsButton").addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.({ navigationUI: "hide" }).catch(() => setStatus("Trình duyệt không cho phép toàn màn hình."));
});
if (!document.documentElement.requestFullscreen) $("fsButton").hidden = true;
// Trình duyệt di động thường thoát toàn màn hình khi mở hộp chọn file. Nhớ trạng thái và vào lại ngay khi có thao tác chạm kế tiếp.
let fsWanted = false, fsPickerAt = 0;
const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
const reFs = () => { if (!fsWanted || isFs()) return; fsWanted = false; (document.documentElement.requestFullscreen?.({ navigationUI: "hide" }) || Promise.resolve()).catch(() => {}); };
$("audioFile").addEventListener("click", () => { fsPickerAt = Date.now(); fsWanted = isFs(); });
$("projectFile")?.addEventListener("click", () => { fsPickerAt = Date.now(); fsWanted = isFs(); });
document.addEventListener("fullscreenchange", () => { if (!isFs() && fsWanted && Date.now() - fsPickerAt > 60000) fsWanted = false; });
$("audioFile").addEventListener("change", () => setTimeout(reFs, 0));
window.addEventListener("focus", () => { if (fsWanted) setTimeout(reFs, 50); });
["pointerdown", "touchend", "keydown"].forEach(t => document.addEventListener(t, () => { if (fsWanted && Date.now() - fsPickerAt < 120000) reFs(); }, true));
let wakeLock = null;
async function setWake(on) {
    try {
        if (on && navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); }
        else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (_) { wakeLock = null; }
}
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); deferredInstall = e; $("installButton").hidden = false; });
$("installButton").addEventListener("click", async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $("installButton").hidden = true;
});
window.addEventListener("appinstalled", () => { $("installButton").hidden = true; setStatus("Đã cài app lên màn hình chính"); });
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
}
if (!window.showDirectoryPicker) { $("exBrowse").hidden = true; $("exPathClear").hidden = true; }


// ───────────────────────── INIT ─────────────────────────
buildInspectorFader();
const firstTrack = addTrack("Audio");
firstTrack.name = "Audio 1";
firstTrack.element.querySelector("strong").textContent = firstTrack.name;
selectTrack(firstTrack);
document.body.dataset.tool = "select";
updateSelectionStatus();
updateTimelineWidth();
renderRuler();
updateTransport();
updatePlayhead();
updateRulerScroll();
syncLocators();
setStatus("Culửabase — Import Audio, đặt Playhead rồi bấm X để cắt");

// ───────────────────────── CONTEXT MENU (chuột phải) ─────────────────────────
function cutClips() { if (!selectedClips.size) return; copyClips(); deleteClip(); }
function toggleMuteSelected() {
    if (!selectedClips.size) return;
    const snap = captureEditState();
    const mute = ![...selectedClips].every(c => c.muted);
    selectedClips.forEach(c => { c.muted = mute; updateClipDisplay(c); });
    pushSnapshot(snap); afterEdit();
    setStatus(mute ? "Clip muted" : "Clip unmuted");
}
function renameClip(clip) {
    const name = prompt("Tên clip:", clip.name);
    if (name === null || !name.trim()) return;
    clip.name = name.trim();
    clip.element.querySelector(".clip-title").textContent = clipLabel(clip);
}
function splitClipAtPointer(clip, time) {
    const snap = captureEditState();
    const right = splitClipAt(clip, time);
    if (!right) { setStatus("Vị trí click quá sát mép clip."); return; }
    pushSnapshot(snap); setSelection([right]); afterEdit(); setStatus("Split at " + formatTime(time));
}
function pasteAt(track, time) {
    selectTrack(track); seekTo(time); pasteClips();
}

const ctxMenu = $("ctxMenu");
function hideContextMenu() { ctxMenu.hidden = true; ctxMenu.innerHTML = ""; }
function showContextMenu(x, y, items) {
    ctxMenu.innerHTML = "";
    items.forEach(item => {
        if (item === "-") { ctxMenu.appendChild(document.createElement("hr")); return; }
        const row = document.createElement("div");
        row.className = "ctx-item" + (item.disabled ? " disabled" : "");
        const label = document.createElement("span"); label.textContent = (item.checked ? "✓ " : "") + item.label;
        row.appendChild(label);
        if (item.key) { const k = document.createElement("small"); k.textContent = item.key; row.appendChild(k); }
        if (!item.disabled) row.addEventListener("click", e => { e.stopPropagation(); hideContextMenu(); item.run(); });
        ctxMenu.appendChild(row);
    });
    ctxMenu.hidden = false; ctxShownAt = performance.now();
    const w = ctxMenu.offsetWidth, h = ctxMenu.offsetHeight;
    ctxMenu.style.left = Math.max(2, Math.min(x, window.innerWidth - w - 4)) + "px";
    ctxMenu.style.top = Math.max(2, Math.min(y, window.innerHeight - h - 4)) + "px";
}

function buildContextItems(target, clientX) {
    const t = timeFromClientX(clientX), ts = snapTime(t);
    const clipEl = target.closest(".audio-clip");
    const clip = clipEl ? allClips().find(c => c.element === clipEl) : null;
    const lane = target.closest(".lane");
    const laneTrack = lane ? tracks.find(tr => tr.lane === lane) : null;
    const trackHead = target.closest(".track");
    const headTrack = trackHead ? tracks.find(tr => tr.element === trackHead) : null;
    const onRuler = !!target.closest("#ruler");
    const mkHit = target.closest(".mk-el");
    if (mkHit) { const mm = markers.find(x => x.id === Number(mkHit.dataset.mk)); if (mm) return markerMenu(mm); }
    const items = [];
    const sel = () => selectedClips.size > 0;
    const addTrackItem = { label: "Thêm Audio Track", run: () => $("addBeat").click() };

    if (onRuler) {
        items.push({ label: "Đặt Playhead tại đây", run: () => seekTo(ts) },
            { label: "Thêm Marker tại đây", key: "Insert", run: () => addMarker(ts) },
            { label: "Đặt Left Locator tại đây", run: () => { locators.auto = false; locators.left = ts; if (locators.right < ts) locators.right = ts; updateLocatorUI(); } },
            { label: "Đặt Right Locator tại đây", run: () => { locators.auto = false; locators.right = ts; if (locators.left > ts) locators.left = ts; updateLocatorUI(); } },
            "-", { label: "Locators = toàn bộ dự án", run: locatorsAuto },
            { label: "Export Audio Mixdown…", key: "Ctrl+Shift+E", run: openExportDialog });
        return items;
    }
    if (headTrack) {
        const btns = headTrack.element.querySelectorAll(".track-controls button");
        items.push({ label: "Mute", checked: headTrack.muted, run: () => btns[0].click() },
            { label: "Solo", checked: headTrack.solo, run: () => btns[1].click() },
            { label: "Record Enable", checked: headTrack.armed, run: () => btns[2].click() },
            { label: "Channel EQ…", checked: eqActive(headTrack), run: () => openEq(headTrack) },
            "-", { label: "Đổi tên track…", run: () => { selectTrack(headTrack); setTimeout(() => startInlineRename(headTrack), 30); } },
            { label: "Import Audio vào track này…", run: () => { selectTrack(headTrack); importAudio(); } },
            "-", addTrackItem,
            { label: "Xoá track", run: () => { selectTrack(headTrack); removeSelectedTrack(); } });
        return items;
    }
    if (clip) {
        if (!selectedClips.has(clip)) selectClip(clip);
        items.push({ label: "Cắt tại vị trí click", run: () => splitClipAtPointer(clip, ts > clip.start + SPLIT_EPS && ts < clip.start + clip.duration - SPLIT_EPS ? ts : t) },
            { label: "Cắt tại Playhead", key: "X", run: cutAtPlayhead },
            "-",
            { label: "Cut", key: "Ctrl+X", run: cutClips },
            { label: "Copy", key: "Ctrl+C", run: copyClips },
            { label: "Paste tại Playhead", key: "Ctrl+V", disabled: !clipboard.length, run: pasteClips },
            { label: "Duplicate", key: "Ctrl+D", run: duplicateClip },
            { label: "Delete", key: "Del", run: deleteClip },
            "-",
            { label: "Mute clip", checked: [...selectedClips].every(c => c.muted), run: toggleMuteSelected },
            { label: "Clip Gain +1 dB", run: () => adjustGain(1) },
            { label: "Clip Gain −1 dB", run: () => adjustGain(-1) },
            { label: "Reset Clip Gain", disabled: [...selectedClips].every(c => (c.gain ?? 1) === 1), run: resetGain },
            { label: "Normalize clip (−1 dBFS)", run: normalizeClips },
            { label: "Bounce Selection", run: bounceSelection },
            { label: "Fade In", checked: (clip.fadeIn || 0) > 0, run: () => setSelectedFade("fadeIn") },
            { label: "Fade Out", checked: (clip.fadeOut || 0) > 0, run: () => setSelectedFade("fadeOut") },
            { label: "Crossfade (2 clip chồng lấn)", disabled: selectedClips.size !== 2, run: crossfadeSelected },
            "-",
            { label: "Đổi tên clip…", run: () => renameClip(clip) },
            { label: "Đặt Locators theo clip", key: "P", run: locatorsFromSelection },
            { label: "Export clip đã chọn…", run: () => { locatorsFromSelection(); $("exRange").value = "locators"; openExportDialog(); } },
            "-", { label: "Chọn tất cả", key: "Ctrl+A", run: () => setSelection(allClips()) });
        return items;
    }
    // Vùng trống của lane
    if (laneTrack) selectTrack(laneTrack);
    if (hasRange() && t >= rangeSelection.start && t <= rangeSelection.end) {
        items.push({ label: "Split Range", run: splitRange },
            { label: "Bounce Selection (vùng này)", run: bounceSelection },
            { label: "Xoá vùng (chừa khoảng trống)", key: "Del", run: () => deleteRange(false) },
            { label: "Xoá vùng + dồn", key: "Shift+Del", run: () => deleteRange(true) },
            "-",
            { label: "Locators = vùng chọn", key: "P", run: locatorsFromSelection },
            { label: "Export vùng chọn…", run: () => { locatorsFromSelection(); $("exRange").value = "locators"; openExportDialog(); } },
            { label: "Bỏ vùng chọn", key: "Esc", run: clearRange }, "-");
    }
    items.push({ label: "Đặt Playhead tại đây", run: () => seekTo(ts) },
        { label: "Paste tại đây", key: "Ctrl+V", disabled: !clipboard.length || !laneTrack, run: () => pasteAt(laneTrack, ts) },
        "-",
        { label: "Đặt Left Locator tại đây", run: () => { locators.auto = false; locators.left = ts; if (locators.right < ts) locators.right = ts; updateLocatorUI(); } },
        { label: "Đặt Right Locator tại đây", run: () => { locators.auto = false; locators.right = ts; if (locators.left > ts) locators.left = ts; updateLocatorUI(); } },
        "-",
        { label: "Chọn tất cả", key: "Ctrl+A", run: () => setSelection(allClips()) },
        { label: "Import Audio vào track này…", run: () => { if (laneTrack) { seekTo(ts); importAudio(); } } },
        addTrackItem);
    return items;
}

// Menu chuột phải: hỗ trợ cả hai kiểu — bấm-nhả rồi chọn, hoặc giữ chuột phải, kéo xuống mục cần chọn rồi nhả.
const ctxDowns = new Map();    // các con trỏ đang giữ (id → vị trí + thời điểm)
let ctxShownAt = 0;
document.addEventListener("contextmenu", event => {
    const t = event.target;
    if (ctxMenu.contains(t)) { event.preventDefault(); return; }          // chuột phải lên chính menu: giữ nguyên, không đóng
    if (t.closest?.("#tpPanel")) { event.preventDefault(); return; }       // bảng chuột ảo: không đóng menu
    if (!t.closest?.(".lane, .track, #ruler")) { hideContextMenu(); return; }
    event.preventDefault();
    if (dragState) return;
    if (Date.now() - lastLongPress < 1500) return;   // đã hiện bằng nhấn giữ
    showContextMenu(event.clientX + 2, event.clientY + 2, buildContextItems(t, event.clientX));
});
document.addEventListener("pointerdown", e => {
    ctxDowns.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now() });
    // chạm vào bảng chuột ảo (để di chuyển con trỏ) không được làm đóng menu
    if (!ctxMenu.contains(e.target) && !e.target.closest?.("#tpPanel")) hideContextMenu();
}, true);
// Giữ → kéo xuống mục cần chọn → nhả: hoạt động với chuột phải, nhấn giữ trên cảm ứng và nút Phải của chuột ảo.
// Nhả ở chỗ cũ hoặc ngoài menu thì menu vẫn mở để chọn tiếp.
document.addEventListener("pointerup", e => {
    const d = ctxDowns.get(e.pointerId); ctxDowns.delete(e.pointerId);
    if (!d || ctxMenu.hidden || d.t >= ctxShownAt) return;                 // chỉ khi menu mở lúc con trỏ đang giữ
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) <= 5) return;
    const row = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".ctx-item");
    if (row) row.click();
}, true);
document.addEventListener("pointercancel", e => { ctxDowns.delete(e.pointerId); }, true);
ctxMenu.addEventListener("contextmenu", e => e.preventDefault());
document.addEventListener("keydown", e => { if (e.key === "Escape") hideContextMenu(); }, true);
window.addEventListener("blur", hideContextMenu);
timelineElement.addEventListener("scroll", hideContextMenu);
document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "x" && !["INPUT", "TEXTAREA", "SELECT"].includes(e.target?.tagName)) {
        e.preventDefault(); cutClips();
    }
});

// ───────────────────────── TOUCHPAD ẢO (như touchpad Windows) ─────────────────────────
const VPID = 4242;                                  // pointerId của chuột ảo
(() => {                                             // pointer capture không áp dụng được cho sự kiện giả lập
    ["setPointerCapture", "releasePointerCapture"].forEach(name => {
        const orig = Element.prototype[name];
        Element.prototype[name] = function (id) { if (id === VPID) return; return orig.call(this, id); };
    });
    const hasCap = Element.prototype.hasPointerCapture;
    Element.prototype.hasPointerCapture = function (id) { return id === VPID ? false : hasCap.call(this, id); };
})();
const tp = { on: false, x: 300, y: 300, down: false, btn: 0, target: null, downX: 0, downY: 0, lastClickT: 0, lastClickX: 0, lastClickY: 0, speed: 1.6 };
const tpCursor = document.createElement("div");
tpCursor.id = "tpCursor";
tpCursor.innerHTML = '<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 1l0 21 5-4.5 3.6 8.2 3.2-1.4-3.6-8 6.8-.4z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
const tpPanel = document.createElement("div");
tpPanel.id = "tpPanel"; tpPanel.hidden = true;
tpPanel.innerHTML = '<div class="tp-head"><span>Chuột ảo</span><select id="tpSize" title="Kích thước bảng"><option value="s">Nhỏ</option><option value="m">Vừa</option><option value="l">Lớn</option><option value="c" hidden>Tuỳ chỉnh</option></select><select id="tpSpeed" title="Tốc độ con trỏ"><option value="1">Chậm</option><option value="1.6" selected>Vừa</option><option value="2.6">Nhanh</option></select><button id="tpMin" title="Thu gọn / mở rộng">−</button><button id="tpClose" title="Tắt chuột ảo">×</button></div>' +
    '<div class="tp-pad" id="tpPad"><i>1 ngón: di chuyển · chạm: click · chạm 2 lần rồi kéo: kéo-thả<br>2 ngón: cuộn · chạm 2 ngón: chuột phải</i></div>' +
    '<div class="tp-btns"><button id="tpLeft">Trái</button><button id="tpRight">Phải</button></div>';
tpPanel.insertAdjacentHTML("beforeend", '<div class="tp-resize" id="tpResize" title="Kéo để đổi kích thước"></div>');
document.body.append(tpCursor, tpPanel);

function tpTargetAt() { return document.elementFromPoint(tp.x, tp.y) || document.body; }
function tpFire(type, target, button = 0, buttons = 0) {
    const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: tp.x, clientY: tp.y, screenX: tp.x, screenY: tp.y, button, buttons };
    const ev = type.startsWith("pointer")
        ? new PointerEvent(type, { ...base, pointerId: VPID, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: buttons ? 0.5 : 0 })
        : new MouseEvent(type, base);
    target.dispatchEvent(ev);
}
function tpSetRange(input) {
    const r = input.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (tp.x - r.left) / r.width));
    const min = Number(input.min || 0), max = Number(input.max || 100), step = Number(input.step) || 1;
    input.value = String(Math.round((min + ratio * (max - min)) / step) * step);
    input.dispatchEvent(new Event("input", { bubbles: true }));
}
function tpPlace() {
    tp.x = Math.max(0, Math.min(window.innerWidth - 2, tp.x)); tp.y = Math.max(0, Math.min(window.innerHeight - 2, tp.y));
    tpCursor.style.transform = "translate(" + tp.x + "px," + tp.y + "px)";
}
function tpMove() {
    tpPlace();
    const target = tp.down ? tp.target : tpTargetAt();
    tpFire("pointermove", target, 0, tp.down ? (tp.btn === 2 ? 2 : 1) : 0);
    tpFire("mousemove", target, 0, tp.down ? 1 : 0);
    if (tp.down && target.matches?.("input[type=range]")) tpSetRange(target);
}
function tpDown(button) {
    if (tp.down) return;
    tp.down = true; tp.btn = button; tp.target = tpTargetAt(); tp.downX = tp.x; tp.downY = tp.y;
    tpCursor.classList.add("pressed");
    const t = tp.target;
    if (!t.closest("input,select,textarea,button,label")) document.activeElement?.blur?.();
    tpFire("pointerdown", t, button, button === 2 ? 2 : 1);
    tpFire("mousedown", t, button, button === 2 ? 2 : 1);
    if (button === 2) tpFire("contextmenu", t, 2, 2);
    if (button === 0 && t.matches?.("input[type=range]")) tpSetRange(t);
    else if (button === 0 && t.matches?.("input:not([type=checkbox]):not([type=file]):not([type=range]),textarea")) t.focus();
}
function tpUp() {
    if (!tp.down) return;
    const t = tp.target, button = tp.btn;
    tp.down = false; tpCursor.classList.remove("pressed");
    tpFire("pointerup", t, button, 0);
    tpFire("mouseup", t, button, 0);
    const now = Date.now();
    if (button === 2) return;
    const moved = Math.hypot(tp.x - tp.downX, tp.y - tp.downY);
    const upTarget = tpTargetAt();
    if (t.matches?.("input[type=range]")) return;
    if (upTarget === t || t.contains(upTarget) || upTarget.contains(t) || moved < 6) {
        const el = moved < 6 ? t : upTarget;
        tpFire("click", el, 0, 0);
        if (now - tp.lastClickT < 400 && Math.hypot(tp.x - tp.lastClickX, tp.y - tp.lastClickY) < 8) { tpFire("dblclick", el, 0, 0); tp.lastClickT = 0; }
        else { tp.lastClickT = now; tp.lastClickX = tp.x; tp.lastClickY = tp.y; }
        if (el.matches?.("select") && el.showPicker) { try { el.showPicker(); } catch (_) {} }
    }
}
function tpClick(button) { tpDown(button); tpUp(); }
function tpScroll(dx, dy) {
    let el = tpTargetAt();
    while (el && el !== document.body) {
      const cs = getComputedStyle(el);
      if (((/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) || (/(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1))) break;
      el = el.parentElement;
    }
    if (!el || el === document.body) el = timelineElement.contains(tpTargetAt()) || $("trackPanel").contains(tpTargetAt()) ? timelineElement : null;
    if (el) { el.scrollLeft -= dx; el.scrollTop -= dy; }
}

// Cử chỉ trên vùng touchpad
const tpPad = $("tpPad"), tpPtrs = new Map();
let tpMode = "none", tpLastTapUp = 0, tpGestureStart = 0, tpTwoMoved = false, tpPadMoved = 0, tpPadStart = 0;
tpPad.addEventListener("pointerdown", e => {
    e.preventDefault(); tpPad.setPointerCapture(e.pointerId);
    tpPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (tpPtrs.size === 1) {
        tpPadStart = Date.now(); tpPadMoved = 0;
        if (tpPadStart - tpLastTapUp < 300) { tpMode = "drag"; tpDown(0); }   // chạm-rồi-kéo
        else tpMode = "move";
    } else if (tpPtrs.size === 2) {
        if (tp.down && tpMode === "drag") tpUp();
        tpMode = "two"; tpGestureStart = Date.now(); tpTwoMoved = false;
    }
});
tpPad.addEventListener("pointermove", e => {
    const p = tpPtrs.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (tpMode === "move" || tpMode === "drag") {
        tpPadMoved += Math.hypot(dx, dy);
        const speed = Math.hypot(dx, dy), accel = tp.speed * (1 + Math.min(speed / 14, 1.4));
        tp.x += dx * accel; tp.y += dy * accel; tpMove();
    } else if (tpMode === "two") {
        if (Math.hypot(dx, dy) > 0.5) tpTwoMoved = tpTwoMoved || Math.hypot(dx, dy) > 1.5;
        tpScroll(dx * 0.5 * 2, dy * 0.5 * 2);
    }
});
function tpPadEnd(e, cancelled) {
    if (!tpPtrs.has(e.pointerId)) return;
    const wasSize = tpPtrs.size;
    tpPtrs.delete(e.pointerId);
    if (wasSize === 1) {
        if (tpMode === "drag") { tpUp(); }
        else if (tpMode === "move" && !cancelled && Date.now() - tpPadStart < 260 && tpPadMoved < 8) { tpClick(0); tpLastTapUp = Date.now(); }
    } else if (wasSize === 2 && tpMode === "two" && !cancelled && !tpTwoMoved && Date.now() - tpGestureStart < 320) {
        tpClick(2);                                   // chạm 2 ngón = chuột phải
    }
    if (tpPtrs.size === 0) tpMode = "none"; else if (tpMode !== "two") tpMode = "none";
}
tpPad.addEventListener("pointerup", e => tpPadEnd(e, false));
tpPad.addEventListener("pointercancel", e => tpPadEnd(e, true));
tpPad.addEventListener("contextmenu", e => e.preventDefault());

[["tpLeft", 0], ["tpRight", 2]].forEach(([id, button]) => {
    const b = $(id);
    b.addEventListener("pointerdown", e => { e.preventDefault(); b.setPointerCapture(e.pointerId); b.classList.add("on"); tpDown(button); });
    const up = () => { b.classList.remove("on"); tpUp(); };
    b.addEventListener("pointerup", up); b.addEventListener("pointercancel", up);
    b.addEventListener("contextmenu", e => e.preventDefault());
});
$("tpSpeed").addEventListener("change", e => { tp.speed = Number(e.target.value); try { localStorage.setItem("cws.tpSpeed", e.target.value); } catch (_) {} });

// Kéo bảng touchpad bằng thanh tiêu đề
tpPanel.querySelector(".tp-head").addEventListener("pointerdown", e => {
    if (e.target.closest("select,button")) return;
    const r = tpPanel.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top;
    const head = e.currentTarget; head.setPointerCapture(e.pointerId);
    const move = ev => { tpPanel.style.left = Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - ox)) + "px"; tpPanel.style.top = Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - oy)) + "px"; tpPanel.style.right = "auto"; tpPanel.style.bottom = "auto"; };
    const done = () => { head.removeEventListener("pointermove", move); head.removeEventListener("pointerup", done); head.removeEventListener("pointercancel", done); };
    head.addEventListener("pointermove", move); head.addEventListener("pointerup", done); head.addEventListener("pointercancel", done);
});

function setTouchpad(on) {
    tp.on = on; tpPanel.hidden = !on; tpCursor.style.display = on ? "block" : "none";
    $("tpToggle").classList.toggle("active", on);
    if (on) { if (tp.x < 2 || tp.x > innerWidth) { tp.x = innerWidth / 2; tp.y = innerHeight / 2; } tpPlace(); }
    else if (tp.down) tpUp();
    try { localStorage.setItem("cws.touchpad", on ? "1" : "0"); } catch (_) {}
    setStatus(on ? "Chuột ảo: BẬT" : "Chuột ảo: TẮT");
}
$("tpToggle").addEventListener("click", () => setTouchpad(!tp.on));
// ---- Nút ảo kiểu game (hiện cùng chuột ảo) ----
(function () {
    const act = { copy: () => $("copyButton").click(), paste: () => $("pasteButton").click(), delete: () => $("deleteButton").click(),
                  zoomin: () => zoomKey(1.15), zoomout: () => zoomKey(1 / 1.15) };
    $("gamePad").querySelectorAll(".vt-grid button").forEach(b => {
        let timer = null;
        const stop = () => { clearInterval(timer); timer = null; b.classList.remove("down"); };
        b.addEventListener("pointerdown", e => {
            e.preventDefault(); e.stopPropagation(); b.classList.add("down");
            try { b.setPointerCapture(e.pointerId); } catch (_) {}
            const k = b.dataset.g; act[k]();
            if (k === "zoomin" || k === "zoomout") timer = setInterval(act[k], 110);      // giữ để zoom liên tục
        });
        ["pointerup", "pointercancel", "lostpointercapture"].forEach(t => b.addEventListener(t, stop));
        b.addEventListener("contextmenu", e => e.preventDefault());
    });
})();
// ---- Bảng Tool ảo: một nút bật/tắt, kéo được, nhớ vị trí ----
function setVirtualTools(on) {
    const pad = $("gamePad"); pad.hidden = !on; $("vtToggle").classList.toggle("active", on);
    if (on) vtClamp();
    try { localStorage.setItem("cws.vt", on ? "1" : "0"); } catch (_) {}
}
function vtClamp() {
    const pad = $("gamePad"), r = pad.getBoundingClientRect();
    if (!pad.style.left) return;
    pad.style.left = Math.max(0, Math.min(innerWidth - r.width, parseFloat(pad.style.left))) + "px";
    pad.style.top = Math.max(0, Math.min(innerHeight - r.height, parseFloat(pad.style.top))) + "px";
}
$("vtToggle").addEventListener("click", () => setVirtualTools($("gamePad").hidden));
$("gamePad").querySelector(".vt-x").addEventListener("click", () => setVirtualTools(false));
(function () {
    const pad = $("gamePad"), head = pad.querySelector(".vt-head");
    try { const sv = JSON.parse(localStorage.getItem("cws.vtPos") || "null"); if (sv) { pad.style.left = sv.x + "px"; pad.style.top = sv.y + "px"; pad.style.bottom = "auto"; } } catch (_) {}
    head.addEventListener("pointerdown", e => {
        if (e.target.closest("button")) return;
        e.preventDefault(); const r = pad.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top;
        head.setPointerCapture(e.pointerId);
        const mv = ev => { pad.style.bottom = "auto"; pad.style.left = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - ox)) + "px"; pad.style.top = Math.max(0, Math.min(innerHeight - r.height, ev.clientY - oy)) + "px"; };
        const up = () => { head.removeEventListener("pointermove", mv); head.removeEventListener("pointerup", up); head.removeEventListener("pointercancel", up); try { localStorage.setItem("cws.vtPos", JSON.stringify({ x: parseFloat(pad.style.left), y: parseFloat(pad.style.top) })); } catch (_) {} };
        head.addEventListener("pointermove", mv); head.addEventListener("pointerup", up); head.addEventListener("pointercancel", up);
    });
    window.addEventListener("resize", vtClamp);
    try { if (localStorage.getItem("cws.vt") === "1") setVirtualTools(true); } catch (_) {}
})();
$("tpClose").addEventListener("click", () => setTouchpad(false));
try {
    const sp = localStorage.getItem("cws.tpSpeed"); if (sp) { tp.speed = Number(sp); $("tpSpeed").value = sp; }
    if (localStorage.getItem("cws.touchpad") === "1") setTouchpad(true);
} catch (_) {}
$("copyButton").addEventListener("click", copyClips);
$("pasteButton").addEventListener("click", pasteClips);

// Hộp thoại EQ: đường cong đáp ứng + 4 điểm kéo được (kéo ngang = tần số, kéo dọc = gain, lăn chuột = Q)
const eqDlg = document.createElement("div");
eqDlg.className = "modal"; eqDlg.id = "eqDialog"; eqDlg.hidden = true;
eqDlg.innerHTML = '<div class="modal-box eq-box"><div class="modal-title eq-title"><strong id="eqTitle">Channel EQ</strong>' +
    '<span class="eq-tools"><button id="eqOn" class="active">EQ On</button><select id="eqPreset"></select><button id="eqReset">Reset</button><button id="eqClose" title="Đóng">×</button></span></div>' +
    '<div class="eq-body"><canvas id="eqCanvas" width="720" height="260"></canvas><div class="eq-bands" id="eqBands"></div></div></div>';
document.body.appendChild(eqDlg);
const eqCanvas = $("eqCanvas"), eqCtx2d = eqCanvas.getContext("2d");
let eqTrack = null, eqScratch = null;
const EQ_FMIN = 20, EQ_FMAX = 20000, EQ_DB = 18;
const eqX = f => Math.log(f / EQ_FMIN) / Math.log(EQ_FMAX / EQ_FMIN) * eqCanvas.width;
const eqF = x => EQ_FMIN * Math.pow(EQ_FMAX / EQ_FMIN, Math.max(0, Math.min(1, x / eqCanvas.width)));
const eqY = g => (1 - (g + EQ_DB) / (2 * EQ_DB)) * eqCanvas.height;
const eqG = y => (1 - Math.max(0, Math.min(1, y / eqCanvas.height))) * 2 * EQ_DB - EQ_DB;

function eqCurve() {
    if (!eqScratch) eqScratch = new OfflineAudioContext(1, 1, 44100);
    const n = 240, freqs = new Float32Array(n), total = new Float32Array(n).fill(0), mag = new Float32Array(n), ph = new Float32Array(n);
    for (let i = 0; i < n; i++) freqs[i] = eqF(i / (n - 1) * eqCanvas.width);
    eqTrack.eq.bands.forEach(b => {
        if (!eqTrack.eq.on) return;
        const f = eqScratch.createBiquadFilter(); f.type = b.type; f.frequency.value = b.f; f.gain.value = b.g; f.Q.value = b.q;
        f.getFrequencyResponse(freqs, mag, ph);
        for (let i = 0; i < n; i++) total[i] += 20 * Math.log10(Math.max(mag[i], 1e-6));
    });
    return { freqs, total };
}
function drawEq() {
    if (!eqTrack) return;
    const c = eqCtx2d, W = eqCanvas.width, H = eqCanvas.height;
    c.clearRect(0, 0, W, H); c.fillStyle = "#16181b"; c.fillRect(0, 0, W, H);
    c.lineWidth = 1; c.font = "11px sans-serif"; c.fillStyle = "#7d838a"; c.strokeStyle = "#2a2d31";
    [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000].forEach(f => { const x = Math.round(eqX(f)) + .5; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); c.fillText(f >= 1000 ? (f / 1000) + "k" : f, x + 3, H - 5); });
    [-12, -6, 0, 6, 12].forEach(g => { const y = Math.round(eqY(g)) + .5; c.strokeStyle = g === 0 ? "#444a50" : "#2a2d31"; c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); c.fillText((g > 0 ? "+" : "") + g + " dB", 4, y - 3); });
    const { freqs, total } = eqCurve();
    c.beginPath();
    total.forEach((db, i) => { const x = eqX(freqs[i]), y = eqY(Math.max(-EQ_DB, Math.min(EQ_DB, db))); i ? c.lineTo(x, y) : c.moveTo(x, y); });
    c.strokeStyle = eqTrack.eq.on ? "#e8eaec" : "#666"; c.lineWidth = 2; c.stroke();
    c.lineTo(W, eqY(0)); c.lineTo(0, eqY(0)); c.closePath(); c.fillStyle = eqTrack.eq.on ? "rgba(75,155,232,.18)" : "rgba(120,120,120,.12)"; c.fill();
    eqTrack.eq.bands.forEach((b, i) => {
        const x = eqX(b.f), y = eqY(b.g);
        c.beginPath(); c.arc(x, y, 9, 0, 7); c.fillStyle = EQ_COLORS[i]; c.globalAlpha = eqTrack.eq.on ? 1 : .45; c.fill(); c.globalAlpha = 1;
        c.lineWidth = 2; c.strokeStyle = "#111"; c.stroke();
        c.fillStyle = "#111"; c.font = "bold 10px sans-serif"; c.textAlign = "center"; c.fillText(String(i + 1), x, y + 3.5); c.textAlign = "start"; c.font = "11px sans-serif";
    });
}
function eqSyncInputs() {
    $("eqBands").querySelectorAll("[data-b]").forEach(inp => {
        const b = eqTrack.eq.bands[+inp.dataset.b]; inp.value = inp.dataset.k === "f" ? Math.round(b.f) : inp.dataset.k === "g" ? b.g.toFixed(1) : b.q.toFixed(2);
    });
    $("eqOn").classList.toggle("active", eqTrack.eq.on); $("eqOn").textContent = eqTrack.eq.on ? "EQ On" : "EQ Off";
}
function eqChanged() { drawEq(); eqSyncInputs(); refreshChannelAudio(); updateEqButtons(); }
function updateEqButtons() {
    const b = $("inspectorEq"); if (b && selectedTrack) b.classList.toggle("eq-on", eqActive(selectedTrack));
    document.querySelectorAll(".mixer-eq").forEach(el => el.classList.toggle("eq-on", eqActive(el._track)));
    if (typeof refreshInspector === "function") refreshInspector();
}
function openEq(track) {
    if (!track || track.type !== "Audio") return;
    eqTrack = track; if (!track.eq) track.eq = makeEq();
    $("eqTitle").textContent = "Channel EQ — " + track.name;
    eqDlg.hidden = false; drawEq(); eqSyncInputs();
}
function closeEq() { eqDlg.hidden = true; eqTrack = null; updateEqButtons(); }
// ô nhập số cho từng band
$("eqBands").innerHTML = [0, 1, 2, 3].map(i => '<div class="eq-band" style="--c:' + EQ_COLORS[i] + '"><b>' + (i + 1) + " · " + ["Low Shelf", "Mid 1", "Mid 2", "High Shelf"][i] + '</b>' +
    '<label>Freq <input data-b="' + i + '" data-k="f" type="number" min="20" max="20000" step="1"> Hz</label>' +
    '<label>Gain <input data-b="' + i + '" data-k="g" type="number" min="-18" max="18" step="0.5"> dB</label>' +
    '<label>Q <input data-b="' + i + '" data-k="q" type="number" min="0.1" max="10" step="0.1"></label></div>').join("");
$("eqBands").addEventListener("change", e => {
    const inp = e.target.closest("[data-b]"); if (!inp || !eqTrack) return;
    const b = eqTrack.eq.bands[+inp.dataset.b], v = Number(inp.value.replace(",", "."));
    if (!isFinite(v)) { eqSyncInputs(); return; }
    eqTrack.eq.on = true;
    if (inp.dataset.k === "f") b.f = Math.max(20, Math.min(20000, v)); else if (inp.dataset.k === "g") b.g = Math.max(-18, Math.min(18, v)); else b.q = Math.max(0.1, Math.min(10, v));
    eqChanged();
});
$("eqBands").addEventListener("keydown", e => e.stopPropagation());
$("eqPreset").innerHTML = '<option value="">Preset…</option>' + Object.keys(EQ_PRESETS).map(n => '<option>' + n + '</option>').join("");
$("eqPreset").addEventListener("change", e => {
    const p = EQ_PRESETS[e.target.value]; e.target.value = ""; if (!p || !eqTrack) return;
    eqTrack.eq.bands.forEach((b, i) => { [b.g, b.f, b.q] = p[i]; }); eqTrack.eq.on = true; eqChanged();
});
$("eqReset").addEventListener("click", () => { if (!eqTrack) return; eqTrack.eq = makeEq(); eqChanged(); });
$("eqOn").addEventListener("click", () => { if (!eqTrack) return; eqTrack.eq.on = !eqTrack.eq.on; eqChanged(); });
$("eqClose").addEventListener("click", closeEq);
eqDlg.addEventListener("pointerdown", e => { if (e.target === eqDlg) closeEq(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && !eqDlg.hidden) { e.stopPropagation(); closeEq(); } }, true);
// kéo điểm EQ
let eqDrag = -1;
const eqPoint = e => { const r = eqCanvas.getBoundingClientRect(); return [(e.clientX - r.left) * eqCanvas.width / r.width, (e.clientY - r.top) * eqCanvas.height / r.height]; };
const eqHit = (px, py) => { let best = -1, bd = 22; eqTrack.eq.bands.forEach((b, i) => { const d = Math.hypot(eqX(b.f) - px, eqY(b.g) - py); if (d < bd) { bd = d; best = i; } }); return best; };
eqCanvas.addEventListener("pointerdown", e => {
    if (!eqTrack) return; e.preventDefault();
    const [px, py] = eqPoint(e); eqDrag = eqHit(px, py);
    if (eqDrag < 0) return;
    eqCanvas.setPointerCapture(e.pointerId); if (!eqTrack.eq.on) eqTrack.eq.on = true; eqChanged();
});
eqCanvas.addEventListener("pointermove", e => {
    if (!eqTrack || eqDrag < 0) return;
    const [px, py] = eqPoint(e), b = eqTrack.eq.bands[eqDrag];
    b.f = Math.round(eqF(px)); b.g = Math.round(eqG(py) * 10) / 10;
    b.g = Math.max(-EQ_DB, Math.min(EQ_DB, b.g)); eqChanged();
});
const eqUp = () => { eqDrag = -1; };
eqCanvas.addEventListener("pointerup", eqUp); eqCanvas.addEventListener("pointercancel", eqUp);
eqCanvas.addEventListener("dblclick", e => { if (!eqTrack) return; const [px, py] = eqPoint(e), i = eqHit(px, py); if (i >= 0) { eqTrack.eq.bands[i].g = 0; eqChanged(); } });
eqCanvas.addEventListener("wheel", e => {
    if (!eqTrack) return; const [px, py] = eqPoint(e), i = eqHit(px, py); if (i < 0) return;
    e.preventDefault(); const b = eqTrack.eq.bands[i]; b.q = Math.max(0.1, Math.min(10, b.q * (e.deltaY < 0 ? 1.12 : 1 / 1.12))); eqChanged();
}, { passive: false });
$("inspectorEq").addEventListener("click", () => openEq(selectedTrack));

// ───────────────────────── TIME / BARS ─────────────────────────
$("timeModeToggle").addEventListener("click", () => { timeMode = !timeMode; applyTimeMode(); refreshArrangement(); setStatus(timeMode ? "Hiển thị: Time (phút:giây)" : "Hiển thị: Bars & Beats"); });
$("snapTime").addEventListener("change", () => setStatus("Snap: " + $("snapTime").selectedOptions[0].textContent));
applyTimeMode(); renderRuler();

// ───────────────────────── SENDS + MÀU TRACK (Inspector) ─────────────────────────
function setTrackColor(track, color) {
    if (!track || !/^#[0-9a-f]{6}$/i.test(color)) return;
    track.color = color;
    track.element.style.setProperty("--tc", color);
    track.clips.forEach(c => { c.element?.style.setProperty("--tc", color); drawWaveform(c); });
    renderMixer(); markColor(track);
    setStatus(track.name + ": đổi màu");
}
function markColor(track) {
    document.querySelectorAll("#colorSwatches [data-color]").forEach(b => b.classList.toggle("on", b.dataset.color.toLowerCase() === (track.color || "").toLowerCase()));
    const ci = $("trackColorInput"); if (ci && /^#[0-9a-f]{6}$/i.test(track.color || "")) ci.value = track.color;
}
$("colorSwatches").innerHTML = TRACK_COLORS.map(c => '<button type="button" data-color="' + c + '" style="background:' + c + '" title="' + c + '"></button>').join("") + '<input id="trackColorInput" type="color" title="Chọn màu khác">';
$("colorSwatches").addEventListener("click", e => { const b = e.target.closest("[data-color]"); if (b && selectedTrack) setTrackColor(selectedTrack, b.dataset.color); });
$("trackColorInput").addEventListener("input", e => { if (selectedTrack) setTrackColor(selectedTrack, e.target.value); });
if (selectedTrack) { markColor(selectedTrack); }

// ───────────────────────── INSPECTOR KIỂU CUBASE ─────────────────────────
function setSecOpen(sec, open) {
    sec.classList.toggle("open", open); sec.querySelector(".cb-sec-body").hidden = !open;
    sec.querySelector(".cb-tri").textContent = open ? "▼" : "▶";
    try { localStorage.setItem("cws.insp." + sec.dataset.sec, open ? "1" : "0"); } catch (_) {}
}
document.querySelectorAll(".cb-sec").forEach(sec => {
    let open = sec.dataset.sec === "sends";      // mặc định: chỉ mở Sends
    try { const v = localStorage.getItem("cws.insp." + sec.dataset.sec); if (v !== null) open = v === "1"; } catch (_) {}
    setSecOpen(sec, open);
    sec.querySelector(".cb-sec-head").addEventListener("click", e => { if (e.target.closest(".cb-pwr")) return; setSecOpen(sec, !sec.classList.contains("open")); });
});
// slot Sends (4 slot: bật/tắt – chọn bus – mức gửi)
function renderSendSlots() {
    const host = $("sendSlots"); host.innerHTML = "";
    const t = selectedTrack; if (!t || t.type !== "Audio") { host.innerHTML = '<div class="cb-note">Chọn một Audio Track.</div>'; return; }
    if (!t.sendSlots) t.sendSlots = makeSendSlots();
    t.sendSlots.forEach((slot, i) => {
        const row = document.createElement("div"); row.className = "cb-slot" + (slot.dest ? "" : " empty");
        const on = document.createElement("button"); on.className = "cb-pwr sm" + (slot.on && slot.dest ? " on" : ""); on.innerHTML = PWR_SVG; on.title = "Bật / tắt Send " + (i + 1);
        on.addEventListener("click", () => { slot.on = !slot.on; renderSendSlots(); refreshChannelAudio(); });
        const sel = document.createElement("select");
        sel.innerHTML = '<option value="">— Không có bus —</option>' + Object.keys(SEND_DESTS).map(k => '<option value="' + k + '"' + (slot.dest === k ? " selected" : "") + ">" + SEND_DESTS[k].label + "</option>").join("");
        sel.addEventListener("change", () => { slot.dest = sel.value; if (slot.dest) slot.on = true; renderSendSlots(); refreshChannelAudio(); });
        const lv = document.createElement("input"); lv.type = "range"; lv.min = 0; lv.max = 100; lv.value = Math.round(slot.level * 100); lv.disabled = !slot.dest; lv.title = "Mức gửi (double-click: về 0)";
        const val = document.createElement("span"); val.textContent = lv.value + "%";
        lv.addEventListener("input", () => { slot.level = Number(lv.value) / 100; val.textContent = lv.value + "%"; refreshChannelAudio(); });
        lv.addEventListener("dblclick", () => { lv.value = 0; lv.dispatchEvent(new Event("input")); });
        if (slot.dest && SEND_DESTS[slot.dest] && SEND_DESTS[slot.dest].edit) {
            row.classList.add("has-ed");
            const ed = document.createElement("button"); ed.className = "cb-pwr sm"; ed.textContent = "e"; ed.title = "Mở cửa sổ plugin của kênh FX"; ed.style.fontStyle = "italic";
            ed.addEventListener("click", () => SEND_DESTS[slot.dest].edit());
            row.append(on, sel, ed, lv, val);
        } else row.append(on, sel, lv, val);
        host.appendChild(row);
    });
}
function renderInsertSlots() {
    const host = $("insertSlots"); host.innerHTML = "";
    const t = selectedTrack; if (!t || t.type !== "Audio") { host.innerHTML = '<div class="cb-note">Chọn một Audio Track.</div>'; return; }
    if (!t.inserts.slots) t.inserts.slots = makeInsertSlots();
    t.inserts.slots.forEach((slot, i) => {
        const row = document.createElement("div"); row.className = "cb-slot ins" + (slot ? "" : " empty");
        const pw = document.createElement("button"); pw.className = "cb-pwr sm" + (slot && slot.on ? " on" : ""); pw.innerHTML = PWR_SVG; pw.title = "Bypass / bật Insert " + (i + 1); pw.disabled = !slot;
        pw.addEventListener("click", () => { slot.on = !slot.on; refreshChannelAudio(); renderInsertSlots(); const w = fxWindows.get(fxKey(t, i)); if (w) w.sync(); });
        const sel = document.createElement("select");
        sel.innerHTML = '<option value="">— Trống —</option>' + Object.keys(INSERT_FX).map(k => '<option value="' + k + '"' + (slot && slot.type === k ? " selected" : "") + ">" + INSERT_FX[k].label + "</option>").join("");
        sel.addEventListener("change", async () => {
            closeFxWindow(t, i);
            if (!sel.value) t.inserts.slots[i] = null;
            else {
                t.inserts.slots[i] = { type: sel.value, on: true, params: INSERT_FX[sel.value].defaults() };
                try { await ensureFxWorklet(getAudioContext()); } catch (err) { setStatus("Không nạp được plugin: " + (err.message || err)); }
            }
            refreshChannelAudio(); renderInsertSlots();
            if (t.inserts.slots[i]) openFxWindow(t, i);                 // chọn plugin xong thì mở cửa sổ như VST
        });
        const ed = document.createElement("button"); ed.className = "cb-pwr sm"; ed.textContent = "e"; ed.title = "Mở cửa sổ plugin"; ed.disabled = !slot;
        ed.style.fontStyle = "italic"; ed.addEventListener("click", () => openFxWindow(t, i));
        row.append(pw, sel, ed); host.appendChild(row);
    });
}
// Cửa sổ plugin nổi (giống cửa sổ VST): kéo bằng thanh tiêu đề, đóng bằng ×
const fxWindows = new Map();
const fxKey = (track, i) => track.id + ":" + i;
function closeFxWindow(track, i) { const w = fxWindows.get(fxKey(track, i)); if (w) { w.el.remove(); fxWindows.delete(fxKey(track, i)); } }
const FX_PRESETS = {
    "Full Reset": [0, 0], "Octave Up": [12, 0], "Octave Down": [-12, 0], "Perfect 5th Up": [7, 0], "Perfect 4th Down": [-5, 0],
    "Major 3rd Up": [4, 0], "Minor 3rd Down": [-3, 0], "Semitone Up": [1, 0], "Semitone Down": [-1, 0], "Detune +20 cents": [0, 20], "Detune -20 cents": [0, -20]
};
const userPresets = () => { try { return JSON.parse(localStorage.getItem("cws.pitchPresets") || "{}"); } catch (_) { return {}; } };
function openNsWindow(o) {
    const key = o.key, p = o.params, slot = o.track.inserts.slots[o.i], D = INSERT_FX.ns1;
    D.normalize(p);
    if (fxWindows.has(key)) { fxWindows.get(key).el.style.zIndex = ++fxZ; return; }
    const el = document.createElement("div"); el.className = "fxwin fx-ns"; el.style.zIndex = ++fxZ;
    el.style.left = (innerWidth < 500 ? Math.max(4, (innerWidth - 330) / 2) : Math.max(8, Math.min(innerWidth - 340, 240 + fxWindows.size * 26))) + "px"; el.style.top = (innerHeight < 560 ? 4 : Math.max(8, 70 + fxWindows.size * 26)) + "px";
    const ticks = side => [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 0].map(v => '<i style="top:' + (100 - v) + '%"><b>' + v + '</b></i>').join("");
    el.innerHTML =
      '<div class="fx-title"><span class="fx-name"></span><button class="fx-x" title="Đóng">×</button></div>' +
      '<div class="ns-body">' +
        '<div class="ns-top"><button class="ns-pwr" title="Bật / bypass">' + PWR_SVG + '</button>' +
          '<div class="ns-mode"><button data-m="stereo">Stereo</button><button data-m="mono">Mono</button></div>' +
          '<div class="ns-logo"><b>NS</b><em class="ns-tag">ST</em><span>Noise Suppressor</span></div></div>' +
        '<div class="ns-main">' +
          '<div class="ns-meter"><div class="ns-mbox"><canvas class="ns-cv"></canvas></div><div class="ns-nf" title="Mức noise nền ước lượng (dB)">-60.0</div><span class="ns-cap">Noise floor</span></div>' +
          '<div class="ns-fwrap"><div class="ns-scale l">' + ticks() + '</div><div class="ns-track" title="Kéo để đổi mức khử (double-click: về 40)"><div class="ns-groove"></div><div class="ns-cap2"><i></i></div></div><div class="ns-scale r">' + ticks() + '</div></div>' +
        '</div>' +
        '<div class="ns-foot"><input class="ns-val" value="40.0" title="Gõ số 0–100"><span class="ns-lat"></span></div>' +
      '</div>';
    const $q = s => el.querySelector(s);
    const tr = $q(".ns-track"), cap = $q(".ns-cap2"), val = $q(".ns-val"), cv = $q(".ns-cv"), nfEl = $q(".ns-nf");
    let raf = 0, lv = { i: -90, nf: -60, th: -60, gr: 0 }, thS = -60, iS = -90;
    const change = () => { D.normalize(p); sync(); refreshChannelAudio(); };
    function sync() {
        $q(".fx-name").textContent = "Noise Suppressor — " + o.track.name + " · Insert " + (o.i + 1);
        cap.style.top = (100 - p.amount) + "%"; if (document.activeElement !== val) val.value = p.amount.toFixed(1);
        el.querySelectorAll(".ns-mode button").forEach(b => b.classList.toggle("on", b.dataset.m === p.mode));
        $q(".ns-tag").textContent = p.mode === "mono" ? "MO" : "ST";
        $q(".ns-pwr").classList.toggle("on", slot.on); el.classList.toggle("fx-off", !slot.on);
        $q(".ns-lat").textContent = "Latency ≈ " + Math.round(1023 / (audioContext?.sampleRate || 48000) * 1000) + " ms (đã bù)";
    }
    const fromY = y => { const r = tr.getBoundingClientRect(), v = Math.max(0, Math.min(100, (1 - (y - r.top) / r.height) * 100)); return v > 98.5 ? 100 : v < 1.5 ? 0 : Math.round(v * 10) / 10; };
    tr.addEventListener("pointerdown", e => {
        e.preventDefault(); tr.setPointerCapture(e.pointerId); p.amount = fromY(e.clientY); change();
        const mv = ev => { p.amount = fromY(ev.clientY); change(); };
        const up = () => { tr.removeEventListener("pointermove", mv); tr.removeEventListener("pointerup", up); tr.removeEventListener("pointercancel", up); };
        tr.addEventListener("pointermove", mv); tr.addEventListener("pointerup", up); tr.addEventListener("pointercancel", up);
    });
    tr.addEventListener("dblclick", () => { p.amount = 40; change(); });
    tr.addEventListener("wheel", e => { e.preventDefault(); p.amount += e.deltaY < 0 ? 1 : -1; change(); }, { passive: false });
    val.addEventListener("change", () => { p.amount = parseFloat(val.value.replace(",", ".")); change(); });
    val.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") val.blur(); });
    el.querySelectorAll(".ns-mode button").forEach(b => b.addEventListener("click", () => { p.mode = b.dataset.m; change(); }));
    $q(".ns-pwr").addEventListener("click", () => { slot.on = !slot.on; refreshChannelAudio(); renderInsertSlots(); sync(); });
    // đồng hồ: thang 0…-48 dB, cột cam từ 0 dB xuống ngưỡng, vạch trắng = mức vào trực tiếp
    function draw() {
        const w = cv.parentElement.clientWidth, h = cv.parentElement.clientHeight; if (!w || !h) return;
        const d = Math.min(2, window.devicePixelRatio || 1); if (cv.width !== Math.round(w * d)) { cv.width = Math.round(w * d); cv.height = Math.round(h * d); }
        const c = cv.getContext("2d"); c.setTransform(d, 0, 0, d, 0, 0); c.clearRect(0, 0, w, h);
        const y = db => Math.max(0, Math.min(h, (-db / 48) * h));
        c.font = "9px sans-serif"; c.textBaseline = "middle"; c.fillStyle = "#c9ccd0"; c.strokeStyle = "rgba(255,255,255,.25)";
        for (let v = 0; v >= -48; v -= 6) { const yy = Math.max(5, Math.min(h - 5, y(v))); c.fillText(String(v), 4, yy); c.beginPath(); c.moveTo(24, yy); c.lineTo(w - 6, yy); c.stroke(); }
        const bx = 30, bw = w - 40, ty = y(thS);
        c.fillStyle = "#e07a1f"; c.fillRect(bx, 0, bw, ty);
        c.fillStyle = "rgba(0,0,0,.35)"; for (let yy = 1; yy < ty; yy += 3) c.fillRect(bx, yy, bw, 1);
        c.fillStyle = "#fff"; c.fillRect(bx - 2, Math.min(h - 2, y(iS)) - 1, bw + 4, 2);
    }
    function tick() {
        raf = requestAnimationFrame(tick);
        const node = trackNodes.get(o.track)?.insertIO?.[o.i]?.fx;
        if (node && node.lvl && slot.on && isPlaying) lv = node.lvl; else lv = { i: -90, nf: lv.nf, th: -60, gr: 0 };
        thS += (lv.th - thS) * 0.25; iS += (lv.i - iS) * 0.4;
        if (isFinite(lv.nf)) nfEl.textContent = Math.max(-99, lv.nf).toFixed(1);
        draw();
    }
    $q(".fx-x").addEventListener("click", () => { cancelAnimationFrame(raf); el.remove(); fxWindows.delete(key); });
    el.addEventListener("pointerdown", () => { el.style.zIndex = ++fxZ; });
    el.addEventListener("keydown", e => e.stopPropagation());
    const bar = $q(".fx-title");
    bar.addEventListener("pointerdown", e => {
        if (e.target.closest("button")) return;
        const r = el.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top; bar.setPointerCapture(e.pointerId);
        const mv = ev => { el.style.left = Math.max(0, Math.min(innerWidth - 80, ev.clientX - ox)) + "px"; el.style.top = Math.max(0, Math.min(innerHeight - 30, ev.clientY - oy)) + "px"; };
        const up = () => { bar.removeEventListener("pointermove", mv); bar.removeEventListener("pointerup", up); bar.removeEventListener("pointercancel", up); };
        bar.addEventListener("pointermove", mv); bar.addEventListener("pointerup", up); bar.addEventListener("pointercancel", up);
    });
    document.body.appendChild(el);
    fxWindows.set(key, { el, sync });
    sync(); raf = requestAnimationFrame(tick);
}
function openFxWindow(track, i) {
    const slot = track.inserts.slots[i]; if (!slot) return;
    const key = fxKey(track, i);
    if (slot.type === "reverb") { openReverbWindow({ key, track, i, params: slot.params }); return; }
    if (slot.type === "ns1") { openNsWindow({ key, track, i, params: slot.params }); return; }
    if (fxWindows.has(key)) { fxWindows.get(key).el.style.zIndex = ++fxZ; return; }
    const p = slot.params; pitchNormalize(p);
    const other = { ...p };                                   // Setup B (bắt đầu giống A)
    let setup = "A", hist = [], redo = [], lastPush = 0, presetName = "Full Reset";
    const el = document.createElement("div"); el.className = "fxwin fx-pitch"; el.style.zIndex = ++fxZ;
    el.style.left = Math.max(10, Math.min(innerWidth - 350, 260 + fxWindows.size * 28)) + "px"; el.style.top = Math.max(10, 70 + fxWindows.size * 28) + "px";
    el.innerHTML =
      '<div class="fx-title"><span class="fx-name"></span><button class="fx-x" title="Đóng">×</button></div>' +
      '<div class="fxh1"><button class="fh-pwr" title="Bật / bypass plugin">' + PWR_SVG + '</button><span class="fh-lat"></span></div>' +
      '<div class="fxh2"><select class="fh-preset"></select><button class="fh-prev" title="Preset trước">▲</button><button class="fh-next" title="Preset sau">▼</button></div>' +
      '<div class="fxh3"><button class="fh-undo" title="Undo">↶</button><button class="fh-redo" title="Redo">↷</button><button class="fh-left" title="Preset trước">←</button><button class="fh-right" title="Preset sau">→</button>' +
      '<button class="fh-ab" title="Chép Setup hiện tại sang Setup còn lại">A→B</button><button class="fh-load" title="Nạp preset đã lưu">Load</button><button class="fh-save" title="Lưu preset">Save</button><button class="fh-help" title="Trợ giúp">?</button></div>' +
      '<div class="fx-help" hidden></div>' +
      '<div class="fxh4"><button class="fh-setup" title="Chuyển Setup A / B">Setup A</button></div>' +
      '<div class="pit-body">' +
        '<div class="pit-grp"><span class="pit-cap">Transpose</span>' +
          '<div class="pit-row2"><label>Semitones<input class="pit-in" data-k="semitones" type="number" min="-24" max="24" step="1"></label><label>Cents<input class="pit-in" data-k="cents" type="number" min="-100" max="100" step="1"></label></div>' +
          '<label class="pit-int">Interval<select class="pit-in" id="pitInt"></select></label>' +
          '<div class="pit-row2"><label>Source Freq.<input class="pit-in" data-k="source" type="number" min="20" max="20000" step="1"></label><label>Destination<input class="pit-in" data-k="dest" type="number" min="5" max="80000" step="1"></label></div>' +
        '</div>' +
        '<div class="pit-ratio"><span class="pit-cap">Ratio</span><div class="rfader" title="Kéo để đổi tone (double-click: về 1.0000)"><div class="rf-line"></div><div class="rf-cap"></div></div><b class="rf-val">1.0000</b></div>' +
      '</div>' +
      '<div class="pit-foot"><span>Mode</span><select class="pit-in" id="pitMode"></select><i class="pit-hint"></i></div>';
    document.body.appendChild(el);
    const $q = sel => el.querySelector(sel);
    $q("#pitInt").innerHTML = INTERVALS.map(([n, st]) => '<option value="' + st + '">' + n + (st ? " up" : "") + '</option>').join("") + INTERVALS.slice(1).map(([n, st]) => '<option value="' + (-st) + '">' + n + " down</option>").join("");
    $q("#pitMode").innerHTML = Object.keys(PITCH_MODES).map(k => '<option value="' + k + '">' + PITCH_MODES[k].label + "</option>").join("");
    const presetSel = $q(".fh-preset");
    const presetList = () => [...Object.keys(FX_PRESETS), ...Object.keys(userPresets()).map(n => "★ " + n)];
    const fillPresets = () => { presetSel.innerHTML = presetList().map(n => '<option>' + n + "</option>").join(""); presetSel.value = presetName; };
    const history = () => { const now = Date.now(); if (now - lastPush > 450) { hist.push(JSON.stringify(p)); if (hist.length > 60) hist.shift(); redo = []; } lastPush = now; };
    const apply = () => refreshChannelAudio();
    const sync = () => {
        const label = (track.name + ": Ins. " + (i + 1) + " - Pitch Shift Stereo");
        $q(".fx-name").textContent = label;
        el.querySelectorAll("[data-k]").forEach(inp => { if (document.activeElement !== inp) inp.value = p[inp.dataset.k]; });
        $q("#pitInt").value = String(Math.abs(p.semitones) <= 12 ? p.semitones : (p.semitones > 0 ? 12 : -12));
        $q("#pitMode").value = p.mode; $q(".pit-hint").textContent = PITCH_MODES[p.mode].hint;
        $q(".rf-val").textContent = pitchRatio(p).toFixed(4);
        const prog = (pitchTotal(p) + 24) / 48, line = $q(".rfader"), h = line.clientHeight || 150;
        $q(".rf-cap").style.top = ((1 - prog) * (h - 22)) + "px";
        $q(".fh-pwr").classList.toggle("on", slot.on); el.classList.toggle("fx-off", !slot.on);
        $q(".fh-setup").textContent = "Setup " + setup;
        $q(".fh-undo").disabled = !hist.length; $q(".fh-redo").disabled = !redo.length;
        const m = PITCH_MODES[p.mode]; $q(".fh-lat").textContent = "Latency ≈ " + Math.round((m.N * 7 / 8) / (audioContext?.sampleRate || 48000) * 1000) + " ms";
        presetSel.value = presetList().includes(presetName) ? presetName : "";
    };
    const change = fn => { history(); fn(); pitchNormalize(p); sync(); apply(); };
    // ô số
    el.querySelectorAll("input[data-k]").forEach(inp => {
        inp.addEventListener("change", () => {
            const k = inp.dataset.k, v = Number(String(inp.value).replace(",", "."));
            if (!isFinite(v)) { sync(); return; }
            change(() => {
                if (k === "semitones" || k === "cents") { p[k] = v; pitchSetFromTotal(p, p.semitones + p.cents / 100); }
                else if (k === "source") { p.source = Math.max(20, Math.min(20000, v)); pitchSetFromTotal(p, 12 * Math.log2(p.dest / p.source)); p.dest = Math.round(p.source * pitchRatio(p) * 100) / 100; }
                else { pitchSetFromTotal(p, 12 * Math.log2(Math.max(5, v) / p.source)); }
            });
        });
        inp.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") inp.blur(); });
        inp.addEventListener("dblclick", () => { if (inp.dataset.k === "semitones" || inp.dataset.k === "cents") change(() => { p[inp.dataset.k] = 0; }); });
    });
    $q("#pitInt").addEventListener("change", e => change(() => { p.semitones = Number(e.target.value); }));
    $q("#pitMode").addEventListener("change", e => change(() => { p.mode = e.target.value; }));
    // fader Ratio
    const rf = $q(".rfader");
    const fromY = ev => { const r = rf.getBoundingClientRect(), pos = 1 - Math.max(0, Math.min(1, (ev.clientY - r.top - 11) / (r.height - 22))); change(() => pitchSetFromTotal(p, pos * 48 - 24)); };
    rf.addEventListener("pointerdown", ev => {
        ev.preventDefault(); rf.setPointerCapture(ev.pointerId); fromY(ev);
        const mv = e2 => fromY(e2), up = () => { rf.removeEventListener("pointermove", mv); rf.removeEventListener("pointerup", up); rf.removeEventListener("pointercancel", up); };
        rf.addEventListener("pointermove", mv); rf.addEventListener("pointerup", up); rf.addEventListener("pointercancel", up);
    });
    rf.addEventListener("dblclick", () => change(() => { p.semitones = 0; p.cents = 0; }));
    // thanh host
    $q(".fh-pwr").addEventListener("click", () => { slot.on = !slot.on; sync(); apply(); renderInsertSlots(); });
    const setPreset = name => {
        const list = presetList(); if (!list.includes(name)) return; presetName = name;
        change(() => {
            if (name.startsWith("★ ")) { const u = userPresets()[name.slice(2)]; if (u) Object.assign(p, u); }
            else { const [st, ct] = FX_PRESETS[name]; p.semitones = st; p.cents = ct; p.mode = p.mode; }
        });
        presetName = name; sync();
    };
    presetSel.addEventListener("change", () => setPreset(presetSel.value));
    const step = d => { const list = presetList(), idx = Math.max(0, list.indexOf(presetName)); setPreset(list[(idx + d + list.length) % list.length]); };
    $q(".fh-prev").addEventListener("click", () => step(-1)); $q(".fh-left").addEventListener("click", () => step(-1));
    $q(".fh-next").addEventListener("click", () => step(1)); $q(".fh-right").addEventListener("click", () => step(1));
    $q(".fh-undo").addEventListener("click", () => { if (!hist.length) return; redo.push(JSON.stringify(p)); Object.assign(p, JSON.parse(hist.pop())); lastPush = 0; sync(); apply(); });
    $q(".fh-redo").addEventListener("click", () => { if (!redo.length) return; hist.push(JSON.stringify(p)); Object.assign(p, JSON.parse(redo.pop())); lastPush = 0; sync(); apply(); });
    $q(".fh-setup").addEventListener("click", () => { const mine = { ...p }; Object.assign(p, other); Object.assign(other, mine); setup = setup === "A" ? "B" : "A"; sync(); apply(); });
    $q(".fh-ab").addEventListener("click", () => { Object.assign(other, p); setStatus("Đã chép Setup " + setup + " sang Setup " + (setup === "A" ? "B" : "A")); });
    $q(".fh-save").addEventListener("click", () => {
        const name = (prompt("Tên preset:", "") || "").trim(); if (!name) return;
        const u = userPresets(); u[name] = { semitones: p.semitones, cents: p.cents, source: p.source, mode: p.mode };
        try { localStorage.setItem("cws.pitchPresets", JSON.stringify(u)); } catch (_) {}
        presetName = "★ " + name; fillPresets(); sync(); setStatus("Đã lưu preset: " + name);
    });
    $q(".fh-load").addEventListener("click", () => {
        const names = Object.keys(userPresets()); if (!names.length) { setStatus("Chưa có preset nào được lưu (bấm Save)."); return; }
        const pick = prompt("Nhập tên preset để nạp:\n" + names.join("\n"), names[0]); if (pick && names.includes(pick.trim())) setPreset("★ " + pick.trim());
    });
    const help = $q(".fx-help");
    help.innerHTML = "<b>Transpose</b>: Semitones / Cents đổi tone; <b>Interval</b> chọn nhanh quãng.<br><b>Source / Destination</b>: nhập tần số gốc và tần số muốn đạt (VD 440 → 466.16), tự suy ra tỉ lệ.<br><b>Ratio</b>: kéo fader hoặc double-click để về 1.0000.<br><b>Mode</b>: Transient giữ attack, Smooth mượt hơn nhưng trễ nhiều hơn.<br><b>Setup A/B</b>: hai bộ thông số để so sánh; A→B chép sang bên kia.";
    $q(".fh-help").addEventListener("click", () => { help.hidden = !help.hidden; });
    $q(".fx-x").addEventListener("click", () => closeFxWindow(track, i));
    el.addEventListener("pointerdown", () => { el.style.zIndex = ++fxZ; });
    el.addEventListener("keydown", e => e.stopPropagation());
    const bar = $q(".fx-title");
    bar.addEventListener("pointerdown", e => {
        if (e.target.closest("button")) return;
        const r = el.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top; bar.setPointerCapture(e.pointerId);
        const mv = ev => { el.style.left = Math.max(0, Math.min(innerWidth - 80, ev.clientX - ox)) + "px"; el.style.top = Math.max(0, Math.min(innerHeight - 30, ev.clientY - oy)) + "px"; };
        const up = () => { bar.removeEventListener("pointermove", mv); bar.removeEventListener("pointerup", up); bar.removeEventListener("pointercancel", up); };
        bar.addEventListener("pointermove", mv); bar.addEventListener("pointerup", up); bar.addEventListener("pointercancel", up);
    });
    fxWindows.set(key, { el, sync });
    fillPresets(); sync();
    requestAnimationFrame(sync);
}
let fxZ = 5000;
function panText(p) { const v = Math.round(Math.abs(p) * 100); return v === 0 ? "C" : (p < 0 ? "L " : "R ") + v; }
function updateInspectorVolume() {
    const t = selectedTrack; if (!t) return;
    const db = gainToDb(t.volume);
    $("volSlider").value = Math.round(dbToFader(db) * 1000);
    $("volRead").textContent = fmtDb(db);
}
function refreshInspector() {
    const t = selectedTrack; if (!t) return;
    document.querySelector(".cb-head").style.setProperty("--tc", t.color || "#4a86c5");
    updateInspectorVolume();
    $("panRead").textContent = panText(t.pan);
    const eqOn = !!(t.eq && t.eq.on), sendOn = t.sendsOn !== false, insOn = t.inserts ? t.inserts.on !== false : true;
    document.querySelector('[data-pwr="eq"]').classList.toggle("on", eqOn);
    document.querySelector('[data-pwr="sends"]').classList.toggle("on", sendOn);
    document.querySelector('[data-pwr="inserts"]').classList.toggle("on", insOn);
    document.querySelector('.cb-sec[data-sec="sends"]').classList.toggle("off", !sendOn);
    document.querySelector('.cb-sec[data-sec="inserts"]').classList.toggle("off", !insOn);
    document.querySelector('.cb-sec[data-sec="eq"]').classList.toggle("off", !eqOn);
    const names = ["Low", "Mid1", "Mid2", "High"];
    $("eqSummary").innerHTML = (t.eq ? t.eq.bands : []).map((b, i) => '<span style="--c:' + EQ_COLORS[i] + '">' + names[i] + " " + (b.f >= 1000 ? (b.f / 1000).toFixed(1) + "k" : Math.round(b.f)) + " · " + (b.g > 0 ? "+" : "") + b.g.toFixed(1) + "</span>").join("");
    renderSendSlots(); renderInsertSlots();
}
$("volSlider").addEventListener("input", e => {
    if (!selectedTrack) return;
    const db = faderToDb(Number(e.target.value) / 1000);
    selectedTrack.volume = dbToGain(db); refreshChannelAudio();
    $("volRead").textContent = fmtDb(db);
    if (inspectorFader) inspectorFader.set(db); syncTrackFaders(selectedTrack, null);
});
$("volSlider").addEventListener("dblclick", () => { $("volSlider").value = Math.round(dbToFader(0) * 1000); $("volSlider").dispatchEvent(new Event("input")); });
$("panInput").addEventListener("input", () => { if (selectedTrack) $("panRead").textContent = panText(selectedTrack.pan); });
$("panInput").addEventListener("dblclick", () => { $("panInput").value = 0; $("panInput").dispatchEvent(new Event("input")); });
document.querySelector('[data-pwr="eq"]').addEventListener("click", () => { if (selectedTrack?.type !== "Audio") return; selectedTrack.eq.on = !selectedTrack.eq.on; refreshChannelAudio(); updateEqButtons(); });
document.querySelector('[data-pwr="sends"]').addEventListener("click", () => { if (!selectedTrack) return; selectedTrack.sendsOn = selectedTrack.sendsOn === false; refreshChannelAudio(); refreshInspector(); });
document.querySelector('[data-pwr="inserts"]').addEventListener("click", () => { if (!selectedTrack) return; selectedTrack.inserts.on = !selectedTrack.inserts.on; refreshChannelAudio(); refreshInspector(); });
$("eqOpenBtn").addEventListener("click", () => openEq(selectedTrack));
$("inspEdit").addEventListener("click", () => { openLowerPanel("mixPanel"); setStatus("Edit Channel: MixConsole"); });
renderInsertSlots();
if (selectedTrack) refreshInspector();

// Kích thước bảng chuột ảo: preset Nhỏ/Vừa/Lớn, kéo góc phải-dưới để chỉnh tự do, nút − để thu gọn
const TP_PRESETS = { s: [170, 84], m: [260, 140], l: [340, 210] };
const tpSizeState = { w: 0, h: 0, preset: "m", min: false };
function tpApplySize() {
    const maxW = Math.max(130, Math.min(560, innerWidth - 16)), maxH = Math.max(60, Math.min(340, innerHeight * 0.5));
    tpSizeState.w = Math.max(130, Math.min(maxW, tpSizeState.w)); tpSizeState.h = Math.max(56, Math.min(maxH, tpSizeState.h));
    tpPanel.style.setProperty("--tp-w", tpSizeState.w + "px"); tpPanel.style.setProperty("--tp-h", tpSizeState.h + "px");
    tpPanel.classList.toggle("tp-min", tpSizeState.min); tpPanel.classList.toggle("tp-narrow", tpSizeState.w < 210);
    $("tpSize").value = tpSizeState.preset; $("tpMin").textContent = tpSizeState.min ? "+" : "−";
    // giữ bảng nằm trong màn hình
    const r = tpPanel.getBoundingClientRect();
    if (tpPanel.style.left) {
        tpPanel.style.left = Math.max(0, Math.min(innerWidth - r.width, r.left)) + "px"; tpPanel.style.top = Math.max(0, Math.min(innerHeight - 36, r.top)) + "px";
    }
    try { localStorage.setItem("cws.tpSize2", JSON.stringify(tpSizeState)); } catch (_) {}
}
function tpSetPreset(p) { const [w, h] = TP_PRESETS[p]; Object.assign(tpSizeState, { w, h, preset: p }); tpApplySize(); }
(() => {
    let saved = null; try { saved = JSON.parse(localStorage.getItem("cws.tpSize2") || "null"); } catch (_) {}
    if (saved && saved.w) Object.assign(tpSizeState, saved);
    else { const [w, h] = TP_PRESETS.m; Object.assign(tpSizeState, { w, h, preset: "m" }); }
    tpApplySize();
})();
$("tpSize").addEventListener("change", e => { if (TP_PRESETS[e.target.value]) { tpSizeState.min = false; tpSetPreset(e.target.value); } });
$("tpMin").addEventListener("click", () => { tpSizeState.min = !tpSizeState.min; tpApplySize(); });
$("tpResize").addEventListener("pointerdown", e => {
    e.preventDefault(); e.stopPropagation();
    const h = $("tpResize"); h.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY, w0 = tpSizeState.w, h0 = tpSizeState.h;
    const move = ev => { tpSizeState.w = w0 + (ev.clientX - sx); tpSizeState.h = h0 + (ev.clientY - sy); tpSizeState.preset = "c"; tpSizeState.min = false; tpApplySize(); };
    const done = () => { h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", done); h.removeEventListener("pointercancel", done); };
    h.addEventListener("pointermove", move); h.addEventListener("pointerup", done); h.addEventListener("pointercancel", done);
});
window.addEventListener("resize", () => { if (tp.on) tpApplySize(); });

// ───────────────────────── ĐỔI BỀ NGANG INSPECTOR / CỘT TRACK ─────────────────────────
const LAYOUT_LIMITS = { insp: [150, 440], tracks: [110, 520] };
const layoutW = { insp: null, tracks: null };           // null = dùng cỡ mặc định theo CSS
try { Object.assign(layoutW, JSON.parse(localStorage.getItem("cws.layoutW") || "{}")); } catch (_) {}
const inspDock = document.querySelector(".inspector-dock");
function clampLayout() {
    const room = Math.max(300, innerWidth - 260);            // chừa chỗ cho timeline
    ["insp", "tracks"].forEach(k => { if (layoutW[k] !== null) layoutW[k] = Math.max(LAYOUT_LIMITS[k][0], Math.min(LAYOUT_LIMITS[k][1], layoutW[k])); });
    const total = (layoutW.insp || 0) + (layoutW.tracks || 0);
    if (total > room) { const f = room / total; ["insp", "tracks"].forEach(k => { if (layoutW[k] !== null) layoutW[k] = Math.max(LAYOUT_LIMITS[k][0], Math.floor(layoutW[k] * f)); }); }
}
function applyLayoutW(save = true) {
    clampLayout();
    [[inspDock, "insp"], [$("trackPanel"), "tracks"]].forEach(([el, k]) => {
        const w = layoutW[k];
        el.style.width = w === null ? "" : w + "px"; el.style.minWidth = w === null ? "" : w + "px";
    });
    $("splitInsp").hidden = getComputedStyle(inspDock).display === "none";
    if ($("trackWidthSlider")) $("trackWidthSlider").value = layoutW.tracks !== null ? layoutW.tracks : Math.round($("trackPanel").getBoundingClientRect().width);
    if (save) { try { localStorage.setItem("cws.layoutW", JSON.stringify(layoutW)); } catch (_) {} }
}
function bindSplitter(handle, key, el) {
    handle.addEventListener("pointerdown", e => {
        if (e.button !== 0) return; e.preventDefault();
        handle.setPointerCapture(e.pointerId); handle.classList.add("drag");
        const x0 = e.clientX, w0 = el.getBoundingClientRect().width;
        const move = ev => { layoutW[key] = Math.round(w0 + ev.clientX - x0); applyLayoutW(false); };
        const done = () => { handle.classList.remove("drag"); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", done); handle.removeEventListener("pointercancel", done); applyLayoutW(true); renderRuler(); };
        handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", done); handle.addEventListener("pointercancel", done);
    });
    handle.addEventListener("dblclick", () => { layoutW[key] = null; applyLayoutW(); setStatus("Bề ngang về mặc định"); });
}
bindSplitter($("splitInsp"), "insp", inspDock);
bindSplitter($("splitTracks"), "tracks", $("trackPanel"));
$("trackWidthSlider")?.addEventListener("input", e => { layoutW.tracks = Number(e.target.value); applyLayoutW(); });
window.addEventListener("resize", () => applyLayoutW(false));
applyLayoutW(false);

(function () { const v = document.getElementById("appVer"); if (v) v.textContent = "v" + APP_VERSION; document.title = "Culửabase Web Studio v" + APP_VERSION; })();
