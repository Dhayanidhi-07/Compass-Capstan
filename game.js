const canvas = document.getElementById("game-canvas");
const context = canvas.getContext("2d");
const stepSeconds = 1 / 60;
const maxFrameSeconds = 0.25;
const azimuthStepDegrees = 1;
const stormDurationSeconds = 180;
const stormWarningSeconds = 45;
const maximumCampaignLevel = 5;
const magneticPulsePeriodSeconds = 18;
const magneticPulseDurationSeconds = 6;
const ambientTemperatureMean = 20;
const ambientTemperatureAmplitude = 12;
const ambientTemperatureCycleSeconds = 180;
const chainThermalExpansionCoefficient = 0.004;
const expandedChainTakeUpMultiplier = 1.5;
const currentResponseRate = 0.8;
const defaultCurrentPhase = Math.PI / 2;
const crankInputBufferCapacity = 12;
const crankInputIntervalSeconds = 1 / 30;
const maximumParticleCount = 320;
const chartStyle = Object.freeze({
  sepiaInk: "#5b3e22",
  sepiaMuted: "rgba(91, 62, 34, 0.36)",
  sepiaFine: "rgba(91, 62, 34, 0.13)",
  brass: "#a77a3b",
  brassWash: "rgba(167, 122, 59, 0.1)",
  brassLightWash: "rgba(180, 139, 81, 0.07)",
  projectionDash: Object.freeze([4, 8]),
  serifFont: 'Georgia, "Times New Roman", serif',
  monospaceFont: '"Courier New", monospace',
});

const bestScoreStorageKey = "compass-capstan-best-score";
const progressStorageKey = "compass-capstan-progress";

function loadBestScore() {
  try {
    const raw = window.localStorage.getItem(bestScoreStorageKey);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

function saveBestScore(value) {
  try {
    window.localStorage.setItem(bestScoreStorageKey, String(Math.floor(value)));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function loadProgress() {
  try {
    const raw = window.localStorage.getItem(progressStorageKey);
    if (!raw) {
      return { highestUnlockedLevel: 1, completedLevels: [] };
    }
    const parsed = JSON.parse(raw);
    const highest = Number.isInteger(parsed?.highestUnlockedLevel)
      ? Math.max(1, Math.min(maximumCampaignLevel, parsed.highestUnlockedLevel))
      : 1;
    const completed = Array.isArray(parsed?.completedLevels)
      ? parsed.completedLevels.filter((lvl) => Number.isInteger(lvl) && lvl >= 1 && lvl <= maximumCampaignLevel)
      : [];
    return { highestUnlockedLevel: highest, completedLevels: completed };
  } catch {
    return { highestUnlockedLevel: 1, completedLevels: [] };
  }
}

function saveProgress(highestUnlockedLevel, completedLevels) {
  try {
    window.localStorage.setItem(
      progressStorageKey,
      JSON.stringify({ highestUnlockedLevel, completedLevels })
    );
  } catch {
    // Ignore storage errors.
  }
}

const initialProgress = loadProgress();

const gameState = {
  gamestate: "start",
  currentlevel: 1,
  highestUnlockedLevel: initialProgress.highestUnlockedLevel,
  completedLevels: initialProgress.completedLevels,
  score: 0,
  bestScore: loadBestScore(),
  levelScoreBreakdown: null,
  soundMuted: false,
  stormtimer: stormDurationSeconds,
  stormduration: stormDurationSeconds,
  ambienttemp: ambientTemperatureMean,
  ambienttemperaturephase: 0,
  ambienttemperaturecycle: ambientTemperatureCycleSeconds,
  activecapstanindex: -1,
  capstans: [],
  barges: [],
  shoals: [],
  currentzones: [],
  movingObstacles: [],
  rotatingBarriers: [],
  dangerZones: [],
  moorings: [],
  particles: [],
};

let soundAudioContext = null;
let soundNoiseBuffer = null;
let soundUnavailableWarningShown = false;
const capstanSoundStates = new WeakMap();
const pendingCrankInputs = [];
let crankInputCooldown = 0;

if (!context) {
  throw new Error("Unable to create a 2D canvas context.");
}

function getSoundAudioContext() {
  if (soundAudioContext) {
    return soundAudioContext;
  }

  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) {
    if (!soundUnavailableWarningShown) {
      console.warn("Web Audio is unavailable; procedural sound effects are disabled.");
      soundUnavailableWarningShown = true;
    }
    return null;
  }

  soundAudioContext = new AudioContextConstructor();
  const noiseLength = Math.ceil(soundAudioContext.sampleRate * 0.3);
  soundNoiseBuffer = soundAudioContext.createBuffer(
    1,
    noiseLength,
    soundAudioContext.sampleRate
  );
  const noiseSamples = soundNoiseBuffer.getChannelData(0);
  for (let index = 0; index < noiseLength; index += 1) {
    const fade = 1 - index / noiseLength;
    noiseSamples[index] = (Math.random() * 2 - 1) * fade;
  }
  return soundAudioContext;
}

function unlockSoundAudio() {
  const audio = getSoundAudioContext();
  if (audio && audio.state === "suspended") {
    audio.resume().catch((error) => {
      console.warn("Unable to resume procedural sound effects.", error);
    });
  }
}

function getPlayableSoundAudioContext() {
  if (gameState.soundMuted) {
    return null;
  }
  return soundAudioContext && soundAudioContext.state !== "closed"
    ? soundAudioContext
    : null;
}

function scheduleSoundTone(audio, frequency, endFrequency, startTime, duration, volume, type = "sine") {
  const oscillator = audio.createOscillator();
  const envelope = audio.createGain();
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, startTime);
  if (endFrequency > 0) {
    oscillator.frequency.exponentialRampToValueAtTime(endFrequency, startTime + duration);
  }
  envelope.gain.setValueAtTime(0.0001, startTime);
  envelope.gain.exponentialRampToValueAtTime(volume, startTime + 0.008);
  envelope.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
  oscillator.connect(envelope);
  envelope.connect(audio.destination);
  oscillator.start(startTime);
  oscillator.stop(startTime + duration + 0.01);
}

function scheduleSoundNoise(audio, startTime, duration, frequency, volume, filterType = "bandpass") {
  if (!soundNoiseBuffer) {
    return;
  }
  const source = audio.createBufferSource();
  const filter = audio.createBiquadFilter();
  const envelope = audio.createGain();
  source.buffer = soundNoiseBuffer;
  filter.type = filterType;
  filter.frequency.setValueAtTime(frequency, startTime);
  filter.Q.setValueAtTime(0.8, startTime);
  envelope.gain.setValueAtTime(0.0001, startTime);
  envelope.gain.exponentialRampToValueAtTime(volume, startTime + 0.004);
  envelope.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
  source.connect(filter);
  filter.connect(envelope);
  envelope.connect(audio.destination);
  source.start(startTime, 0, duration);
}

function playRatchetClick() {
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  const now = audio.currentTime;
  scheduleSoundNoise(audio, now, 0.025, 3200, 0.09, "highpass");
  scheduleSoundTone(audio, 1750, 900, now, 0.018, 0.035, "triangle");
}

function playPawlClank(engaged) {
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  const now = audio.currentTime;
  const frequency = engaged ? 760 : 510;
  scheduleSoundNoise(audio, now, 0.11, frequency, 0.07);
  scheduleSoundTone(audio, frequency * 0.8, 180, now, 0.16, 0.055, "triangle");
}

function playTensionCreak(tensionRatio) {
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  const now = audio.currentTime;
  const pitch = 165 - Math.min(1, tensionRatio) * 55;
  scheduleSoundNoise(audio, now, 0.2, 430, 0.045);
  scheduleSoundTone(audio, pitch, pitch * 0.72, now, 0.19, 0.025, "sawtooth");
}

function playOutcomeChime(victory) {
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  const now = audio.currentTime;
  const notes = victory
    ? [523.25, 659.25, 783.99, 1046.5]
    : [392, 311.13, 233.08];
  for (let index = 0; index < notes.length; index += 1) {
    const startTime = now + index * (victory ? 0.11 : 0.16);
    scheduleSoundTone(
      audio,
      notes[index],
      notes[index] * (victory ? 1 : 0.88),
      startTime,
      victory ? 0.24 : 0.38,
      victory ? 0.085 : 0.075,
      victory ? "sine" : "triangle"
    );
  }
}

let dangerPulseCooldown = 0;
let hazardImpactCooldown = 0;

function playHazardImpact() {
  if (hazardImpactCooldown > 0) {
    return;
  }
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  hazardImpactCooldown = 0.28;
  const now = audio.currentTime;
  scheduleSoundNoise(audio, now, 0.14, 240, 0.11, "lowpass");
  scheduleSoundTone(audio, 130, 58, now, 0.18, 0.09, "sawtooth");
}

function playDangerZonePulse() {
  if (dangerPulseCooldown > 0) {
    return;
  }
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  dangerPulseCooldown = 0.55;
  const now = audio.currentTime;
  scheduleSoundTone(audio, 220, 165, now, 0.22, 0.05, "triangle");
}

function playLevelIntroChime() {
  const audio = getPlayableSoundAudioContext();
  if (!audio) {
    return;
  }
  const now = audio.currentTime;
  scheduleSoundTone(audio, 392, 392, now, 0.16, 0.06, "sine");
  scheduleSoundTone(audio, 523.25, 523.25, now + 0.1, 0.24, 0.07, "sine");
}

function getCapstanSoundState(capstan) {
  let state = capstanSoundStates.get(capstan);
  if (!state) {
    state = { creakCooldown: 0 };
    capstanSoundStates.set(capstan, state);
  }
  return state;
}

function updateTensionSound(capstan, previousTension, tension) {
  const threshold = getPawlSlipThreshold(capstan);
  const previousRatio = previousTension / threshold;
  const tensionRatio = tension / threshold;
  const soundState = getCapstanSoundState(capstan);
  if (
    tensionRatio >= 0.35
    && soundState.creakCooldown === 0
    && (previousRatio < 0.35 || tensionRatio >= previousRatio + 0.06)
  ) {
    playTensionCreak(tensionRatio);
    soundState.creakCooldown = tensionRatio >= 0.75 ? 0.7 : 1.1;
  }
}

function updateCapstanSoundTimers(capstan, deltaSeconds) {
  const soundState = getCapstanSoundState(capstan);
  soundState.creakCooldown = Math.max(0, soundState.creakCooldown - deltaSeconds);
}

function strokeInk(targetContext, color = chartStyle.sepiaInk, width = 1) {
  targetContext.save();
  targetContext.strokeStyle = color;
  targetContext.lineWidth = width;
  targetContext.setLineDash([]);
  targetContext.stroke();
  targetContext.restore();
}

function fillBrass(targetContext, color = chartStyle.brass) {
  targetContext.save();
  targetContext.fillStyle = color;
  targetContext.fill();
  targetContext.restore();
}

function drawProjectionLine(targetContext, x1, y1, x2, y2, options = {}) {
  const {
    color = chartStyle.sepiaMuted,
    width = 0.8,
    dash = chartStyle.projectionDash,
  } = options;

  targetContext.save();
  targetContext.beginPath();
  targetContext.moveTo(x1, y1);
  targetContext.lineTo(x2, y2);
  targetContext.strokeStyle = color;
  targetContext.lineWidth = width;
  targetContext.setLineDash(dash);
  targetContext.stroke();
  targetContext.restore();
}

function drawCanvasText(targetContext, text, x, y, options = {}) {
  const {
    family,
    size = 14,
    weight = "normal",
    color = chartStyle.sepiaInk,
    align = "left",
    baseline = "alphabetic",
    maxWidth,
  } = options;
  const pixelRatio = canvasPixelRatio || 1;
  const crispX = Math.round(x * pixelRatio) / pixelRatio;
  const crispY = Math.round(y * pixelRatio) / pixelRatio;

  targetContext.save();
  targetContext.font = `${weight} ${size}px ${family}`;
  targetContext.fillStyle = color;
  targetContext.textAlign = align;
  targetContext.textBaseline = baseline;

  if (maxWidth === undefined) {
    targetContext.fillText(String(text), crispX, crispY);
  } else {
    targetContext.fillText(String(text), crispX, crispY, maxWidth);
  }
  targetContext.restore();
}

function drawSerifText(targetContext, text, x, y, options = {}) {
  drawCanvasText(targetContext, text, x, y, {
    ...options,
    family: chartStyle.serifFont,
  });
}

function drawMonospaceText(targetContext, text, x, y, options = {}) {
  drawCanvasText(targetContext, text, x, y, {
    ...options,
    family: chartStyle.monospaceFont,
  });
}

function ensurePawlEngaged(capstan) {
  if (capstan.pawlEngaged === undefined) {
    capstan.pawlEngaged = true;
  }
  if (typeof capstan.pawlEngaged !== "boolean") {
    throw new TypeError("Capstan pawlEngaged must be a boolean.");
  }
  return capstan.pawlEngaged;
}

function drawCapstanPawl(targetContext, radius, engaged, slipping) {
  const pivotAngle = -Math.PI / 4;
  const contactAngle = pivotAngle + 0.1;
  const pivotX = Math.cos(pivotAngle) * radius * 1.16;
  const pivotY = Math.sin(pivotAngle) * radius * 1.16;
  const contactRadius = engaged && !slipping ? radius * 0.87 : radius * 1.1;
  const contactX = Math.cos(contactAngle) * contactRadius;
  const contactY = Math.sin(contactAngle) * contactRadius;
  const leverX = contactX - pivotX;
  const leverY = contactY - pivotY;
  const leverLength = Math.hypot(leverX, leverY);
  const normalX = -leverY / leverLength;
  const normalY = leverX / leverLength;
  const leverWidth = radius * 0.065;
  const tipX = contactX + (leverX / leverLength) * leverWidth * 1.6;
  const tipY = contactY + (leverY / leverLength) * leverWidth * 1.6;

  targetContext.beginPath();
  targetContext.moveTo(pivotX + normalX * leverWidth, pivotY + normalY * leverWidth);
  targetContext.lineTo(contactX + normalX * leverWidth * 0.55, contactY + normalY * leverWidth * 0.55);
  targetContext.lineTo(tipX, tipY);
  targetContext.lineTo(contactX - normalX * leverWidth * 0.55, contactY - normalY * leverWidth * 0.55);
  targetContext.lineTo(pivotX - normalX * leverWidth, pivotY - normalY * leverWidth);
  targetContext.closePath();
  fillBrass(targetContext, slipping ? "#c34b37" : engaged ? "#8f3f2d" : "#dfbf81");
  strokeInk(targetContext, chartStyle.sepiaInk, 0.85);

  targetContext.beginPath();
  targetContext.arc(pivotX, pivotY, radius * 0.13, 0, Math.PI * 2);
  fillBrass(targetContext, "#e4c47f");
  strokeInk(targetContext, chartStyle.sepiaInk, 0.9);
  targetContext.beginPath();
  targetContext.arc(pivotX, pivotY, radius * 0.045, 0, Math.PI * 2);
  fillBrass(targetContext, chartStyle.sepiaInk);
}

function drawTensionGauge(targetContext, radius, capstan) {
  if (capstan.assignedBargeIndex === undefined || capstan.assignedBargeIndex === -1) {
    return;
  }

  const tension = capstan.chainTension ?? 0;
  const threshold = getPawlSlipThreshold(capstan);
  if (!Number.isFinite(tension) || tension < 0) {
    throw new TypeError("Capstan chainTension must be a non-negative finite number.");
  }

  const width = radius * 1.55;
  const height = Math.max(3, radius * 0.11);
  const left = -width / 2;
  const top = -radius * 1.86;
  const progress = Math.min(1, tension / (threshold * 1.25));
  const redZoneStart = width * 0.8;
  const slipping = (capstan.pawlSlipTimer ?? 0) > 0;

  targetContext.save();
  targetContext.fillStyle = "rgba(54, 41, 28, 0.88)";
  targetContext.fillRect(left, top, width, height);
  targetContext.fillStyle = "rgba(176, 59, 43, 0.62)";
  targetContext.fillRect(left + redZoneStart, top, width - redZoneStart, height);
  targetContext.fillStyle = slipping || tension >= threshold ? "#bd4634" : "#b58a4a";
  targetContext.fillRect(left, top, width * progress, height);
  targetContext.strokeStyle = "rgba(70, 47, 28, 0.9)";
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(left, top, width, height);
  drawMonospaceText(targetContext, slipping ? "SLIP" : "LOAD", 0, top - 4, {
    size: Math.max(6, radius * 0.22),
    weight: "bold",
    color: slipping ? "#a53b2d" : chartStyle.sepiaInk,
    align: "center",
    baseline: "bottom",
  });
  targetContext.restore();
}

function drawSelectionHalo(targetContext, radius) {
  targetContext.save();
  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 1.48, 0, Math.PI * 2);
  targetContext.strokeStyle = "rgba(199, 145, 54, 0.9)";
  targetContext.lineWidth = Math.max(1.5, radius * 0.055);
  targetContext.shadowColor = "rgba(237, 191, 91, 0.85)";
  targetContext.shadowBlur = radius * 0.3;
  targetContext.stroke();

  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 1.58, 0, Math.PI * 2);
  targetContext.setLineDash([2, 5]);
  targetContext.strokeStyle = "rgba(170, 119, 43, 0.6)";
  targetContext.lineWidth = Math.max(0.7, radius * 0.018);
  targetContext.shadowBlur = 0;
  targetContext.stroke();
  targetContext.restore();
}

function drawCapstan(targetContext, capstan, selected = false) {
  const { x, y } = capstan;
  const radius = capstan.radius ?? 34;
  const rotation = capstan.rotation ?? 0;
  const toothCount = capstan.toothCount ?? 16;
  const pawlEngaged = ensurePawlEngaged(capstan);

  if (
    !Number.isFinite(x)
    || !Number.isFinite(y)
    || !Number.isFinite(radius)
    || !Number.isFinite(rotation)
    || radius <= 0
    || !Number.isInteger(toothCount)
    || toothCount < 8
  ) {
    throw new TypeError("Capstans require finite coordinates, a positive radius, and at least 8 teeth.");
  }

  targetContext.save();
  targetContext.translate(x, y);

  if (selected) {
    drawSelectionHalo(targetContext, radius);
  }

  const baseGradient = targetContext.createRadialGradient(
    -radius * 0.35,
    -radius * 0.38,
    radius * 0.08,
    0,
    0,
    radius * 1.3
  );
  baseGradient.addColorStop(0, "#e5cb91");
  baseGradient.addColorStop(0.7, "#b58a4a");
  baseGradient.addColorStop(1, "#76542d");

  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 1.28, 0, Math.PI * 2);
  fillBrass(targetContext, baseGradient);
  strokeInk(targetContext, chartStyle.sepiaInk, 1.2);

  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 1.12, 0, Math.PI * 2);
  strokeInk(targetContext, "rgba(255, 232, 179, 0.75)", 1);

  const boltCount = 6;
  for (let i = 0; i < boltCount; i += 1) {
    const angle = (Math.PI * 2 * i) / boltCount - Math.PI / 2;
    const boltX = Math.cos(angle) * radius * 1.12;
    const boltY = Math.sin(angle) * radius * 1.12;
    const boltRadius = radius * 0.075;

    targetContext.beginPath();
    targetContext.arc(boltX, boltY, boltRadius, 0, Math.PI * 2);
    fillBrass(targetContext, "#e4c47f");
    strokeInk(targetContext, chartStyle.sepiaInk, 0.9);

    targetContext.beginPath();
    targetContext.moveTo(boltX - boltRadius * 0.42, boltY);
    targetContext.lineTo(boltX + boltRadius * 0.42, boltY);
    strokeInk(targetContext, "rgba(74, 49, 25, 0.8)", 0.8);
  }

  targetContext.save();
  targetContext.rotate(rotation);

  const rootRadius = radius * 0.86;
  const toothStep = (Math.PI * 2) / toothCount;
  let firstPoint = true;
  targetContext.beginPath();
  for (let tooth = 0; tooth < toothCount; tooth += 1) {
    const toothAngle = tooth * toothStep;
    const toothPoints = [
      [toothAngle - toothStep * 0.5, rootRadius],
      [toothAngle - toothStep * 0.28, radius],
      [toothAngle + toothStep * 0.28, radius],
      [toothAngle + toothStep * 0.5, rootRadius],
    ];

    for (const [angle, pointRadius] of toothPoints) {
      const pointX = Math.cos(angle) * pointRadius;
      const pointY = Math.sin(angle) * pointRadius;
      if (firstPoint) {
        targetContext.moveTo(pointX, pointY);
        firstPoint = false;
      } else {
        targetContext.lineTo(pointX, pointY);
      }
    }
  }
  targetContext.closePath();

  const gearGradient = targetContext.createRadialGradient(
    -radius * 0.25,
    -radius * 0.3,
    radius * 0.08,
    0,
    0,
    radius
  );
  gearGradient.addColorStop(0, "#f0d99f");
  gearGradient.addColorStop(0.65, "#bd914e");
  gearGradient.addColorStop(1, "#805a2e");
  fillBrass(targetContext, gearGradient);
  strokeInk(targetContext, chartStyle.sepiaInk, 1.15);

  targetContext.lineCap = "round";
  for (let i = 0; i < 8; i += 1) {
    const angle = (Math.PI * 2 * i) / 8;
    targetContext.beginPath();
    targetContext.moveTo(Math.cos(angle) * radius * 0.2, Math.sin(angle) * radius * 0.2);
    targetContext.lineTo(Math.cos(angle) * radius * 0.59, Math.sin(angle) * radius * 0.59);
    strokeInk(targetContext, "rgba(91, 62, 34, 0.78)", radius * 0.065);
  }

  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 0.66, 0, Math.PI * 2);
  strokeInk(targetContext, "rgba(255, 232, 179, 0.9)", radius * 0.025);

  const drumGradient = targetContext.createRadialGradient(
    -radius * 0.12,
    -radius * 0.16,
    radius * 0.03,
    0,
    0,
    radius * 0.43
  );
  drumGradient.addColorStop(0, "#f3dba0");
  drumGradient.addColorStop(0.72, "#bd914e");
  drumGradient.addColorStop(1, "#76542d");
  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 0.43, 0, Math.PI * 2);
  fillBrass(targetContext, drumGradient);
  strokeInk(targetContext, chartStyle.sepiaInk, 1);

  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 0.16, 0, Math.PI * 2);
  fillBrass(targetContext, "#8b642f");
  strokeInk(targetContext, "rgba(255, 232, 179, 0.8)", 1);

  targetContext.beginPath();
  targetContext.arc(0, 0, radius * 0.055, 0, Math.PI * 2);
  fillBrass(targetContext, "#5b3e22");

  targetContext.restore();
  drawCapstanPawl(targetContext, radius, pawlEngaged, (capstan.pawlSlipTimer ?? 0) > 0);
  drawTensionGauge(targetContext, radius, capstan);
  targetContext.restore();
}

function drawBarge(targetContext, barge) {
  const { x, y } = barge;
  const vx = barge.vx ?? 0;
  const vy = barge.vy ?? 0;
  const length = barge.length ?? 108;
  const beam = barge.beam ?? 42;
  const rotation = barge.rotation ?? 0;
  const speed = Math.hypot(vx, vy);

  if (
    !Number.isFinite(x)
    || !Number.isFinite(y)
    || !Number.isFinite(vx)
    || !Number.isFinite(vy)
    || !Number.isFinite(length)
    || !Number.isFinite(beam)
    || !Number.isFinite(rotation)
    || length <= 0
    || beam <= 0
  ) {
    throw new TypeError("Barges require finite position and velocity, plus positive length and beam.");
  }

  const hull = getBargeHullState(barge);
  targetContext.save();
  targetContext.translate(x, y);
  targetContext.rotate(rotation);

  if (speed > 0.5) {
    const wakeAlpha = Math.min(0.34, 0.1 + speed / 180);
    targetContext.strokeStyle = `rgba(82, 124, 132, ${wakeAlpha})`;
    targetContext.lineWidth = Math.max(0.8, beam * 0.025);
    for (let i = 0; i < 3; i += 1) {
      const spread = beam * (0.25 + i * 0.17);
      targetContext.beginPath();
      targetContext.moveTo(-length * 0.38, 0);
      targetContext.quadraticCurveTo(-length * (0.62 + i * 0.08), -spread * 0.45, -length * (0.8 + i * 0.08), -spread);
      targetContext.moveTo(-length * 0.38, 0);
      targetContext.quadraticCurveTo(-length * (0.62 + i * 0.08), spread * 0.45, -length * (0.8 + i * 0.08), spread);
      targetContext.stroke();
    }
  }

  const hullGradient = targetContext.createLinearGradient(0, -beam / 2, 0, beam / 2);
  hullGradient.addColorStop(0, "#70452a");
  hullGradient.addColorStop(0.5, "#a87542");
  hullGradient.addColorStop(1, "#633d26");
  targetContext.beginPath();
  targetContext.moveTo(length * 0.54, 0);
  targetContext.lineTo(length * 0.3, -beam * 0.43);
  targetContext.lineTo(-length * 0.37, -beam * 0.43);
  targetContext.lineTo(-length * 0.5, -beam * 0.28);
  targetContext.lineTo(-length * 0.5, beam * 0.28);
  targetContext.lineTo(-length * 0.37, beam * 0.43);
  targetContext.lineTo(length * 0.3, beam * 0.43);
  targetContext.closePath();
  targetContext.fillStyle = hullGradient;
  targetContext.fill();
  strokeInk(targetContext, "#4e321f", Math.max(1, beam * 0.045));

  targetContext.beginPath();
  targetContext.moveTo(length * 0.43, 0);
  targetContext.lineTo(length * 0.25, -beam * 0.32);
  targetContext.lineTo(-length * 0.34, -beam * 0.32);
  targetContext.lineTo(-length * 0.42, -beam * 0.2);
  targetContext.lineTo(-length * 0.42, beam * 0.2);
  targetContext.lineTo(-length * 0.34, beam * 0.32);
  targetContext.lineTo(length * 0.25, beam * 0.32);
  targetContext.closePath();
  targetContext.fillStyle = "#c39a66";
  targetContext.fill();
  strokeInk(targetContext, "rgba(77, 48, 28, 0.8)", Math.max(0.7, beam * 0.02));

  for (let i = 0; i < 3; i += 1) {
    const crateX = -length * 0.23 + i * length * 0.23;
    const crateWidth = length * 0.19;
    const crateHeight = beam * 0.48;
    targetContext.fillStyle = i % 2 === 0 ? "#b17c46" : "#c18e54";
    targetContext.fillRect(crateX - crateWidth / 2, -crateHeight / 2, crateWidth, crateHeight);
    targetContext.beginPath();
    targetContext.rect(crateX - crateWidth / 2, -crateHeight / 2, crateWidth, crateHeight);
    strokeInk(targetContext, "#70472a", Math.max(0.7, beam * 0.018));
    targetContext.beginPath();
    targetContext.moveTo(crateX - crateWidth * 0.32, 0);
    targetContext.lineTo(crateX + crateWidth * 0.32, 0);
    strokeInk(targetContext, "rgba(86, 54, 30, 0.7)", Math.max(0.5, beam * 0.014));
  }

  targetContext.restore();

  if (speed > 0.5) {
    const vectorLength = Math.min(speed * 0.55, length * 1.15);
    const vectorScale = vectorLength / speed;
    const endX = x + vx * vectorScale;
    const endY = y + vy * vectorScale;
    drawProjectionLine(targetContext, x, y, endX, endY, {
      color: "rgba(58, 95, 104, 0.82)",
      width: 1.25,
      dash: [5, 4],
    });

    const vectorAngle = Math.atan2(vy, vx);
    const headSize = Math.max(5, beam * 0.16);
    targetContext.beginPath();
    targetContext.moveTo(endX, endY);
    targetContext.lineTo(
      endX - Math.cos(vectorAngle - 0.55) * headSize,
      endY - Math.sin(vectorAngle - 0.55) * headSize
    );
    targetContext.lineTo(
      endX - Math.cos(vectorAngle + 0.55) * headSize,
      endY - Math.sin(vectorAngle + 0.55) * headSize
    );
    targetContext.closePath();
    fillBrass(targetContext, "rgba(58, 95, 104, 0.9)");
  }

  const hullGaugeWidth = Math.min(56, Math.max(32, length * 0.48));
  const hullGaugeX = x - hullGaugeWidth / 2;
  const hullGaugeY = y - beam / 2 - 10;
  const hullRatio = hull.integrity / hull.maximum;
  targetContext.fillStyle = "rgba(57, 42, 30, 0.72)";
  targetContext.fillRect(hullGaugeX, hullGaugeY, hullGaugeWidth, 4);
  targetContext.fillStyle = hullRatio > 0.55
    ? "rgba(74, 105, 73, 0.9)"
    : hullRatio > 0.25
      ? "rgba(167, 122, 59, 0.95)"
      : "rgba(166, 54, 43, 0.95)";
  targetContext.fillRect(hullGaugeX + 1, hullGaugeY + 1, (hullGaugeWidth - 2) * hullRatio, 2);
}

function addParticle(particle) {
  if (gameState.particles.length < maximumParticleCount) {
    gameState.particles.push(particle);
  }
}

function emitBargeWakeParticles(barge, deltaSeconds) {
  const speed = Math.hypot(barge.vx ?? 0, barge.vy ?? 0);
  if (speed < 1.5) {
    barge.wakeEmissionAccumulator = 0;
    return;
  }

  const accumulator = barge.wakeEmissionAccumulator ?? 0;
  if (!Number.isFinite(accumulator) || accumulator < 0) {
    throw new TypeError("Barge wakeEmissionAccumulator must be a non-negative finite number.");
  }
  const emissionRate = Math.min(18, speed * 1.15);
  let accumulatedEmission = accumulator + emissionRate * deltaSeconds;
  const heading = barge.rotation ?? 0;
  const forwardX = Math.cos(heading);
  const forwardY = Math.sin(heading);
  const length = barge.length ?? 108;
  const beam = barge.beam ?? 42;
  while (accumulatedEmission >= 1) {
    accumulatedEmission -= 1;
    const lateralOffset = (Math.random() - 0.5) * beam * 0.7;
    const life = 0.65 + Math.random() * 0.55;
    addParticle({
      type: "foam",
      x: barge.x - forwardX * length * 0.42 - forwardY * lateralOffset,
      y: barge.y - forwardY * length * 0.42 + forwardX * lateralOffset,
      vx: -(barge.vx ?? 0) * 0.16 + (Math.random() - 0.5) * 5,
      vy: -(barge.vy ?? 0) * 0.16 + (Math.random() - 0.5) * 5,
      life,
      maxLife: life,
      size: 1.5 + Math.random() * 2.5,
    });
  }
  barge.wakeEmissionAccumulator = accumulatedEmission;
}

function spawnPawlSlipSparks(capstan) {
  const radius = capstan.radius ?? 34;
  const originX = capstan.x + Math.cos(-Math.PI / 4) * radius * 0.9;
  const originY = capstan.y + Math.sin(-Math.PI / 4) * radius * 0.9;
  for (let index = 0; index < 12; index += 1) {
    const angle = -Math.PI / 4 + (Math.random() - 0.5) * 1.8;
    const speed = 65 + Math.random() * 100;
    const life = 0.45 + Math.random() * 0.3;
    addParticle({
      type: "spark",
      x: originX,
      y: originY,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      life,
      maxLife: life,
      size: 1.8 + Math.random() * 1.8,
      color: index % 3 === 0 ? "#fff2b0" : "#f08c35",
    });
  }
}

function updateParticleEffects(deltaSeconds) {
  for (let index = gameState.particles.length - 1; index >= 0; index -= 1) {
    const particle = gameState.particles[index];
    particle.life -= deltaSeconds;
    if (particle.life <= 0) {
      gameState.particles.splice(index, 1);
      continue;
    }

    if (particle.type === "spark") {
      particle.vy += 105 * deltaSeconds;
      particle.vx *= Math.exp(-0.45 * deltaSeconds);
      particle.vy *= Math.exp(-0.12 * deltaSeconds);
    } else {
      particle.vx *= Math.exp(-1.4 * deltaSeconds);
      particle.vy *= Math.exp(-1.4 * deltaSeconds);
      particle.size += 2.2 * deltaSeconds;
    }
    particle.x += particle.vx * deltaSeconds;
    particle.y += particle.vy * deltaSeconds;
  }
}

function drawParticleEffects(targetContext) {
  targetContext.save();
  for (const particle of gameState.particles) {
    const alpha = Math.max(0, Math.min(1, particle.life / particle.maxLife));
    if (particle.type === "spark") {
      targetContext.beginPath();
      targetContext.moveTo(particle.x, particle.y);
      targetContext.lineTo(
        particle.x - particle.vx * 0.06,
        particle.y - particle.vy * 0.06
      );
      targetContext.strokeStyle = particle.color;
      targetContext.globalAlpha = alpha;
      targetContext.lineWidth = Math.max(1.1, particle.size * alpha);
      targetContext.lineCap = "round";
      targetContext.shadowColor = particle.color;
      targetContext.shadowBlur = 3;
      targetContext.stroke();
    } else {
      targetContext.beginPath();
      targetContext.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
      targetContext.fillStyle = "rgba(193, 225, 215, 0.42)";
      targetContext.strokeStyle = "rgba(232, 247, 234, 0.86)";
      targetContext.globalAlpha = alpha;
      targetContext.lineWidth = 0.8;
      targetContext.shadowBlur = 0;
      targetContext.fill();
      targetContext.stroke();
    }
  }
  targetContext.restore();
}

function getBargeHullState(barge) {
  const maximum = barge.maxHullIntegrity ?? 100;
  const integrity = barge.hullIntegrity ?? maximum;
  if (
    !Number.isFinite(maximum)
    || maximum <= 0
    || !Number.isFinite(integrity)
    || integrity < 0
    || integrity > maximum
  ) {
    throw new TypeError("Barge hull integrity must be between zero and a positive maxHullIntegrity.");
  }
  return { integrity, maximum };
}

function updateBarge(barge, deltaSeconds) {
  if (isBargeDocked(barge)) {
    barge.vx = 0;
    barge.vy = 0;
    barge.angularVelocity = 0;
    barge.forceX = 0;
    barge.forceY = 0;
    return;
  }

  const vx = barge.vx ?? 0;
  const vy = barge.vy ?? 0;
  const rotation = barge.rotation ?? 0;
  const angularVelocity = barge.angularVelocity ?? 0;
  const waterDrag = barge.waterDrag ?? 0.16;
  const alignmentRate = barge.alignmentRate ?? 2.8;
  const mass = barge.mass ?? 1000;
  const bargeCurrentResponseRate = barge.currentResponseRate ?? currentResponseRate;
  const appliedForceX = barge.forceX ?? 0;
  const appliedForceY = barge.forceY ?? 0;
  const currentVelocity = getCurrentVelocityAt(barge.x, barge.y);
  const forceX = appliedForceX + (currentVelocity.vx - vx) * mass * bargeCurrentResponseRate;
  const forceY = appliedForceY + (currentVelocity.vy - vy) * mass * bargeCurrentResponseRate;

  if (
    !Number.isFinite(barge.x)
    || !Number.isFinite(barge.y)
    || !Number.isFinite(vx)
    || !Number.isFinite(vy)
    || !Number.isFinite(rotation)
    || !Number.isFinite(angularVelocity)
    || !Number.isFinite(waterDrag)
    || waterDrag < 0
    || !Number.isFinite(alignmentRate)
    || alignmentRate <= 0
    || !Number.isFinite(mass)
    || mass <= 0
    || !Number.isFinite(bargeCurrentResponseRate)
    || bargeCurrentResponseRate <= 0
    || !Number.isFinite(forceX)
    || !Number.isFinite(forceY)
    || !Number.isFinite(deltaSeconds)
    || deltaSeconds < 0
  ) {
    throw new TypeError("Barge kinematics, drag, alignment rate, and timestep must be valid finite values.");
  }

  const damping = Math.exp(-waterDrag * deltaSeconds);
  barge.vx = (vx + (forceX / mass) * deltaSeconds) * damping;
  barge.vy = (vy + (forceY / mass) * deltaSeconds) * damping;
  barge.forceX = 0;
  barge.forceY = 0;
  barge.x += barge.vx * deltaSeconds;
  barge.y += barge.vy * deltaSeconds;
  barge.rotation = rotation;

  const speed = Math.hypot(barge.vx, barge.vy);
  if (speed > 0.1 && deltaSeconds > 0) {
    const targetRotation = Math.atan2(barge.vy, barge.vx);
    const angleDifference = ((targetRotation - rotation + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    const rotationChange = angleDifference * (1 - Math.exp(-alignmentRate * deltaSeconds));
    barge.angularVelocity = rotationChange / deltaSeconds;
    barge.rotation = rotation + rotationChange;
  } else {
    barge.angularVelocity = angularVelocity * Math.exp(-alignmentRate * deltaSeconds);
  }
}

function getShoalGeometry(shoal) {
  const vertices = shoal.vertices;
  if (!Array.isArray(vertices) || vertices.length < 3) {
    throw new TypeError("Shoals require at least three finite polygon vertices.");
  }

  let doubleArea = 0;
  let centroidXSum = 0;
  let centroidYSum = 0;
  for (let index = 0; index < vertices.length; index += 1) {
    const vertex = vertices[index];
    const next = vertices[(index + 1) % vertices.length];
    if (
      !vertex
      || !next
      || !Number.isFinite(vertex.x)
      || !Number.isFinite(vertex.y)
      || !Number.isFinite(next.x)
      || !Number.isFinite(next.y)
    ) {
      throw new TypeError("Shoal vertices must have finite x and y coordinates.");
    }

    const cross = vertex.x * next.y - next.x * vertex.y;
    doubleArea += cross;
    centroidXSum += (vertex.x + next.x) * cross;
    centroidYSum += (vertex.y + next.y) * cross;
  }
  if (Math.abs(doubleArea) < 0.000001) {
    throw new TypeError("Shoal polygon vertices must enclose a non-zero area.");
  }

  return {
    vertices,
    winding: Math.sign(doubleArea),
    centroidX: centroidXSum / (3 * doubleArea),
    centroidY: centroidYSum / (3 * doubleArea),
  };
}

function isPointInsidePolygon(x, y, vertices) {
  let inside = false;
  for (let index = 0, previous = vertices.length - 1; index < vertices.length; previous = index, index += 1) {
    const currentVertex = vertices[index];
    const previousVertex = vertices[previous];
    const crossesRay = (currentVertex.y > y) !== (previousVertex.y > y);
    if (
      crossesRay
      && x < (
        (previousVertex.x - currentVertex.x) * (y - currentVertex.y)
      ) / (previousVertex.y - currentVertex.y) + currentVertex.x
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function findCircleShoalCollision(x, y, radius, shoal) {
  const geometry = getShoalGeometry(shoal);
  const inside = isPointInsidePolygon(x, y, geometry.vertices);
  let nearestDistanceSquared = Infinity;
  let nearestX = 0;
  let nearestY = 0;
  let outwardX = 0;
  let outwardY = 0;

  for (let index = 0; index < geometry.vertices.length; index += 1) {
    const start = geometry.vertices[index];
    const end = geometry.vertices[(index + 1) % geometry.vertices.length];
    const edgeX = end.x - start.x;
    const edgeY = end.y - start.y;
    const edgeLengthSquared = edgeX * edgeX + edgeY * edgeY;
    if (edgeLengthSquared === 0) {
      continue;
    }

    const projection = Math.max(0, Math.min(
      1,
      ((x - start.x) * edgeX + (y - start.y) * edgeY) / edgeLengthSquared
    ));
    const closestX = start.x + edgeX * projection;
    const closestY = start.y + edgeY * projection;
    const dx = x - closestX;
    const dy = y - closestY;
    const distanceSquared = dx * dx + dy * dy;
    if (distanceSquared < nearestDistanceSquared) {
      nearestDistanceSquared = distanceSquared;
      nearestX = closestX;
      nearestY = closestY;
      const edgeLength = Math.sqrt(edgeLengthSquared);
      outwardX = (geometry.winding * edgeY) / edgeLength;
      outwardY = (-geometry.winding * edgeX) / edgeLength;
    }
  }

  const distance = Math.sqrt(nearestDistanceSquared);
  if (!inside && distance > radius) {
    return null;
  }

  let normalX = outwardX;
  let normalY = outwardY;
  if (!inside && distance > 0.000001) {
    normalX = (x - nearestX) / distance;
    normalY = (y - nearestY) / distance;
  }
  return {
    normalX,
    normalY,
    penetration: inside ? radius + distance : radius - distance,
  };
}

function drawShoals(targetContext) {
  for (const shoal of gameState.shoals) {
    const geometry = getShoalGeometry(shoal);
    targetContext.beginPath();
    geometry.vertices.forEach((vertex, index) => {
      if (index === 0) {
        targetContext.moveTo(vertex.x, vertex.y);
      } else {
        targetContext.lineTo(vertex.x, vertex.y);
      }
    });
    targetContext.closePath();
    targetContext.fillStyle = "rgba(104, 79, 53, 0.16)";
    targetContext.fill();
    strokeInk(targetContext, "rgba(78, 56, 37, 0.86)", 1.8);

    for (const scale of [0.78, 0.56, 0.34]) {
      targetContext.beginPath();
      geometry.vertices.forEach((vertex, index) => {
        const x = geometry.centroidX + (vertex.x - geometry.centroidX) * scale;
        const y = geometry.centroidY + (vertex.y - geometry.centroidY) * scale;
        if (index === 0) {
          targetContext.moveTo(x, y);
        } else {
          targetContext.lineTo(x, y);
        }
      });
      targetContext.closePath();
      strokeInk(targetContext, "rgba(78, 56, 37, 0.5)", 0.9);
    }
  }
}

function resolveBargeShoalCollisions(barge) {
  if (isBargeDocked(barge)) {
    return false;
  }

  const collisionRadius = barge.collisionRadius ?? (barge.beam ?? 42) / 2;
  if (!Number.isFinite(collisionRadius) || collisionRadius <= 0) {
    throw new TypeError("Barge collisionRadius must be a positive finite number.");
  }

  const restitution = barge.collisionRestitution ?? 0.42;
  const damageScale = barge.shoalDamageScale ?? 4.5;
  if (
    !Number.isFinite(restitution)
    || restitution < 0
    || restitution > 1
    || !Number.isFinite(damageScale)
    || damageScale < 0
  ) {
    throw new TypeError("Barge collisionRestitution must be between zero and one and shoalDamageScale non-negative.");
  }

  let collided = false;
  for (const shoal of gameState.shoals) {
    const collision = findCircleShoalCollision(barge.x, barge.y, collisionRadius, shoal);
    if (!collision) {
      continue;
    }

    collided = true;
    barge.x += collision.normalX * (collision.penetration + 0.01);
    barge.y += collision.normalY * (collision.penetration + 0.01);
    const inwardSpeed = barge.vx * collision.normalX + barge.vy * collision.normalY;
    if (inwardSpeed < 0) {
      const impactSpeed = -inwardSpeed;
      barge.vx -= (1 + restitution) * inwardSpeed * collision.normalX;
      barge.vy -= (1 + restitution) * inwardSpeed * collision.normalY;
      const hull = getBargeHullState(barge);
      barge.hullIntegrity = Math.max(0, hull.integrity - impactSpeed * damageScale);
    }
  }
  return collided;
}

function updateMovingObstacles(deltaSeconds) {
  for (const obstacle of gameState.movingObstacles) {
    obstacle.phase = ((obstacle.phase ?? 0) + (obstacle.speed ?? 0.9) * deltaSeconds) % (Math.PI * 2);
    const t = (1 - Math.cos(obstacle.phase)) * 0.5;
    obstacle.x = obstacle.startX + (obstacle.endX - obstacle.startX) * t;
    obstacle.y = obstacle.startY + (obstacle.endY - obstacle.startY) * t;
  }
}

function resolveBargeMovingObstacleCollisions(barge) {
  if (isBargeDocked(barge) || gameState.movingObstacles.length === 0) {
    return false;
  }
  const bargeRadius = barge.collisionRadius ?? (barge.beam ?? 42) / 2;
  const restitution = 0.5;
  let collided = false;

  for (const obstacle of gameState.movingObstacles) {
    const dx = barge.x - obstacle.x;
    const dy = barge.y - obstacle.y;
    const minDist = bargeRadius + obstacle.radius;
    const dist = Math.hypot(dx, dy);
    if (dist >= minDist) {
      continue;
    }

    collided = true;
    const nx = dist > 0.0001 ? dx / dist : 1;
    const ny = dist > 0.0001 ? dy / dist : 0;
    const penetration = minDist - dist;
    barge.x += nx * (penetration + 0.5);
    barge.y += ny * (penetration + 0.5);

    const inwardSpeed = barge.vx * nx + barge.vy * ny;
    if (inwardSpeed < 0) {
      const impactSpeed = -inwardSpeed;
      barge.vx -= (1 + restitution) * inwardSpeed * nx;
      barge.vy -= (1 + restitution) * inwardSpeed * ny;
      const hull = getBargeHullState(barge);
      barge.hullIntegrity = Math.max(0, hull.integrity - Math.max(6, impactSpeed * 2.4));
      playHazardImpact();
    } else {
      barge.vx += nx * 8;
      barge.vy += ny * 8;
      const hull = getBargeHullState(barge);
      barge.hullIntegrity = Math.max(0, hull.integrity - 4);
      playHazardImpact();
    }
  }
  return collided;
}

function drawMovingObstacles(targetContext) {
  for (const obstacle of gameState.movingObstacles) {
    targetContext.save();
    drawProjectionLine(
      targetContext,
      obstacle.startX,
      obstacle.startY,
      obstacle.endX,
      obstacle.endY,
      { color: "rgba(143, 63, 45, 0.34)", width: 1.1, dash: [4, 6] }
    );

    const pulse = 0.5 + 0.5 * Math.sin((obstacle.phase ?? 0) * 3);
    targetContext.beginPath();
    targetContext.arc(obstacle.x, obstacle.y, obstacle.radius + 4 + pulse * 4, 0, Math.PI * 2);
    strokeInk(targetContext, "rgba(143, 63, 45, 0.28)", 1);

    targetContext.beginPath();
    targetContext.arc(obstacle.x, obstacle.y, obstacle.radius, 0, Math.PI * 2);
    fillBrass(targetContext, "#8f3f2d");
    strokeInk(targetContext, "#462319", 1.8);

    targetContext.beginPath();
    targetContext.arc(obstacle.x, obstacle.y, obstacle.radius * 0.58, 0, Math.PI * 2);
    fillBrass(targetContext, "#d49a4a");
    strokeInk(targetContext, "#462319", 1);

    const rot = (obstacle.phase ?? 0) * 2;
    for (let i = 0; i < 4; i += 1) {
      const a = rot + (i * Math.PI) / 2;
      targetContext.beginPath();
      targetContext.moveTo(obstacle.x, obstacle.y);
      targetContext.lineTo(
        obstacle.x + Math.cos(a) * obstacle.radius * 0.9,
        obstacle.y + Math.sin(a) * obstacle.radius * 0.9
      );
      strokeInk(targetContext, "#462319", 1.2);
    }

    if (obstacle.label) {
      drawMonospaceText(targetContext, obstacle.label, obstacle.x, obstacle.y - obstacle.radius - 10, {
        size: 6.5,
        weight: "bold",
        color: "#7a3022",
        align: "center",
        baseline: "middle",
      });
    }
    targetContext.restore();
  }
}

function updateRotatingBarriers(deltaSeconds) {
  for (const barrier of gameState.rotatingBarriers) {
    barrier.angle = ((barrier.angle ?? 0) + (barrier.angularVelocity ?? 0.5) * deltaSeconds) % (Math.PI * 2);
  }
}

function resolveBargeRotatingBarrierCollisions(barge) {
  if (isBargeDocked(barge) || gameState.rotatingBarriers.length === 0) {
    return false;
  }
  const bargeRadius = barge.collisionRadius ?? (barge.beam ?? 42) / 2;
  const restitution = 0.52;
  let collided = false;

  for (const barrier of gameState.rotatingBarriers) {
    const halfLen = barrier.length / 2;
    const cosA = Math.cos(barrier.angle);
    const sinA = Math.sin(barrier.angle);
    const x1 = barrier.x - cosA * halfLen;
    const y1 = barrier.y - sinA * halfLen;
    const x2 = barrier.x + cosA * halfLen;
    const y2 = barrier.y + sinA * halfLen;

    const segDx = x2 - x1;
    const segDy = y2 - y1;
    const segLenSq = segDx * segDx + segDy * segDy;
    const t = segLenSq > 0
      ? Math.max(0, Math.min(1, ((barge.x - x1) * segDx + (barge.y - y1) * segDy) / segLenSq))
      : 0;
    const closestX = x1 + t * segDx;
    const closestY = y1 + t * segDy;
    const dx = barge.x - closestX;
    const dy = barge.y - closestY;
    const dist = Math.hypot(dx, dy);
    const minDist = bargeRadius + barrier.thickness / 2;

    if (dist >= minDist) {
      continue;
    }

    collided = true;
    const nx = dist > 0.0001 ? dx / dist : -sinA;
    const ny = dist > 0.0001 ? dy / dist : cosA;
    const penetration = minDist - dist;
    barge.x += nx * (penetration + 0.6);
    barge.y += ny * (penetration + 0.6);

    const inwardSpeed = barge.vx * nx + barge.vy * ny;
    if (inwardSpeed < 0) {
      const impactSpeed = -inwardSpeed;
      barge.vx -= (1 + restitution) * inwardSpeed * nx;
      barge.vy -= (1 + restitution) * inwardSpeed * ny;
      const hull = getBargeHullState(barge);
      barge.hullIntegrity = Math.max(0, hull.integrity - Math.max(8, impactSpeed * 2.6));
      playHazardImpact();
    } else {
      barge.vx += nx * 10;
      barge.vy += ny * 10;
      const hull = getBargeHullState(barge);
      barge.hullIntegrity = Math.max(0, hull.integrity - 5);
      playHazardImpact();
    }
  }
  return collided;
}

function drawRotatingBarriers(targetContext) {
  for (const barrier of gameState.rotatingBarriers) {
    const halfLen = barrier.length / 2;
    targetContext.save();

    // Swept path ring
    targetContext.beginPath();
    targetContext.arc(barrier.x, barrier.y, halfLen, 0, Math.PI * 2);
    targetContext.setLineDash([4, 6]);
    strokeInk(targetContext, "rgba(143, 63, 45, 0.25)", 1);
    targetContext.setLineDash([]);

    // Rotating boom arm
    targetContext.translate(barrier.x, barrier.y);
    targetContext.rotate(barrier.angle);
    targetContext.fillStyle = "#6e4726";
    targetContext.fillRect(-halfLen, -barrier.thickness / 2, barrier.length, barrier.thickness);
    targetContext.strokeStyle = "#3a2411";
    targetContext.lineWidth = 1.4;
    targetContext.strokeRect(-halfLen, -barrier.thickness / 2, barrier.length, barrier.thickness);

    // Warning stripes along arm
    const stripeCount = 5;
    const stripeSpacing = barrier.length / stripeCount;
    targetContext.fillStyle = "rgba(189, 70, 52, 0.72)";
    for (let i = 0; i < stripeCount; i += 2) {
      targetContext.fillRect(
        -halfLen + i * stripeSpacing + 2,
        -barrier.thickness / 2 + 1,
        stripeSpacing - 4,
        barrier.thickness - 2
      );
    }

    // Center brass pivot hub
    targetContext.beginPath();
    targetContext.arc(0, 0, barrier.thickness * 0.9, 0, Math.PI * 2);
    fillBrass(targetContext, chartStyle.brass);
    strokeInk(targetContext, "#3a2411", 1.5);
    targetContext.restore();

    if (barrier.label) {
      drawMonospaceText(targetContext, barrier.label, barrier.x, barrier.y - halfLen - 10, {
        size: 6.5,
        weight: "bold",
        color: "#7a3022",
        align: "center",
        baseline: "middle",
      });
    }
  }
}

function updateDangerZones(deltaSeconds) {
  for (const zone of gameState.dangerZones) {
    zone.phase = ((zone.phase ?? 0) + (zone.swirlSpeed ?? 1.8) * deltaSeconds) % (Math.PI * 2);
  }
}

function applyDangerZoneEffects(barge, deltaSeconds) {
  if (isBargeDocked(barge) || gameState.dangerZones.length === 0) {
    return;
  }
  const bargeRadius = barge.collisionRadius ?? (barge.beam ?? 42) / 2;
  for (const zone of gameState.dangerZones) {
    const dx = barge.x - zone.x;
    const dy = barge.y - zone.y;
    const dist = Math.hypot(dx, dy);
    if (dist < zone.radius + bargeRadius * 0.4) {
      const hull = getBargeHullState(barge);
      barge.hullIntegrity = Math.max(0, hull.integrity - (zone.damagePerSecond ?? 12) * deltaSeconds);
      // Slight swirl turbulence inside danger zone
      const nx = dist > 0.001 ? dx / dist : 0;
      const ny = dist > 0.001 ? dy / dist : 1;
      barge.forceX = (barge.forceX ?? 0) + (-ny * 180);
      barge.forceY = (barge.forceY ?? 0) + (nx * 180);
      playDangerZonePulse();
    }
  }
}

function drawDangerZones(targetContext) {
  for (const zone of gameState.dangerZones) {
    targetContext.save();
    const pulse = 0.85 + 0.15 * Math.sin(zone.phase ?? 0);
    targetContext.beginPath();
    targetContext.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
    targetContext.fillStyle = `rgba(166, 54, 43, ${0.1 * pulse})`;
    targetContext.fill();
    targetContext.setLineDash([6, 4]);
    strokeInk(targetContext, "rgba(166, 54, 43, 0.72)", 1.5);
    targetContext.setLineDash([]);

    for (let ring = 0.72; ring >= 0.36; ring -= 0.36) {
      targetContext.beginPath();
      targetContext.arc(
        zone.x,
        zone.y,
        zone.radius * ring,
        zone.phase ?? 0,
        (zone.phase ?? 0) + Math.PI * 1.3
      );
      strokeInk(targetContext, "rgba(166, 54, 43, 0.45)", 1.2);
    }

    drawMonospaceText(targetContext, zone.label ?? "DANGER ZONE", zone.x, zone.y, {
      size: 6.5,
      weight: "bold",
      color: "#8f3f2d",
      align: "center",
      baseline: "middle",
    });
    targetContext.restore();
  }
}

function getMooringBounds(mooring) {
  const maxDockingSpeed = mooring.maxDockingSpeed ?? 8;
  if (
    !Number.isFinite(mooring.x)
    || !Number.isFinite(mooring.y)
    || !Number.isFinite(mooring.width)
    || !Number.isFinite(mooring.height)
    || mooring.width <= 0
    || mooring.height <= 0
    || !Number.isFinite(maxDockingSpeed)
    || maxDockingSpeed < 0
  ) {
    throw new TypeError("Moorings require finite coordinates, positive dimensions, and a non-negative maxDockingSpeed.");
  }
  return {
    x: mooring.x,
    y: mooring.y,
    width: mooring.width,
    height: mooring.height,
    maxDockingSpeed,
  };
}

function isBargeDocked(barge) {
  const mooringIndex = barge.dockedMooringIndex;
  if (mooringIndex === undefined || mooringIndex === -1) {
    return false;
  }
  if (!Number.isInteger(mooringIndex) || mooringIndex < 0 || mooringIndex >= gameState.moorings.length) {
    throw new RangeError("dockedMooringIndex must refer to an existing mooring or be -1.");
  }
  return true;
}

function tryDockBarge(barge, bargeIndex) {
  if (isBargeDocked(barge)) {
    return true;
  }

  const collisionRadius = barge.collisionRadius ?? (barge.beam ?? 42) / 2;
  const speed = Math.hypot(barge.vx ?? 0, barge.vy ?? 0);
  if (!Number.isFinite(collisionRadius) || collisionRadius <= 0 || !Number.isFinite(speed)) {
    throw new TypeError("Docking barges require a positive collision radius and finite velocity.");
  }

  for (let index = 0; index < gameState.moorings.length; index += 1) {
    const mooring = gameState.moorings[index];
    const bounds = getMooringBounds(mooring);
    if (mooring.assignedBargeIndex !== undefined) {
      if (
        !Number.isInteger(mooring.assignedBargeIndex)
        || mooring.assignedBargeIndex < 0
        || mooring.assignedBargeIndex >= gameState.barges.length
      ) {
        throw new RangeError("Mooring assignedBargeIndex must refer to an existing barge.");
      }
      if (mooring.assignedBargeIndex !== bargeIndex) {
        continue;
      }
    }

    if (
      speed > bounds.maxDockingSpeed
      || barge.x - collisionRadius < bounds.x
      || barge.x + collisionRadius > bounds.x + bounds.width
      || barge.y - collisionRadius < bounds.y
      || barge.y + collisionRadius > bounds.y + bounds.height
    ) {
      continue;
    }
    const occupied = gameState.barges.some(
      (otherBarge) => otherBarge !== barge && otherBarge.dockedMooringIndex === index
    );
    if (occupied) {
      continue;
    }

    barge.dockedMooringIndex = index;
    barge.vx = 0;
    barge.vy = 0;
    barge.angularVelocity = 0;
    barge.forceX = 0;
    barge.forceY = 0;
    gameState.score += 250;
    updateScoreHud();
    return true;
  }
  return false;
}

function drawMoorings(targetContext) {
  for (let index = 0; index < gameState.moorings.length; index += 1) {
    const mooring = gameState.moorings[index];
    const bounds = getMooringBounds(mooring);
    if (
      mooring.assignedBargeIndex !== undefined
      && (
        !Number.isInteger(mooring.assignedBargeIndex)
        || mooring.assignedBargeIndex < 0
        || mooring.assignedBargeIndex >= gameState.barges.length
      )
    ) {
      throw new RangeError("Mooring assignedBargeIndex must refer to an existing barge.");
    }
    const occupied = gameState.barges.some(
      (barge) => barge.dockedMooringIndex === index
    );
    const color = occupied ? "rgba(74, 105, 73, 0.78)" : "rgba(167, 122, 59, 0.78)";

    targetContext.save();
    targetContext.fillStyle = occupied
      ? "rgba(74, 105, 73, 0.055)"
      : "rgba(167, 122, 59, 0.045)";
    targetContext.fillRect(bounds.x, bounds.y, bounds.width, bounds.height);
    targetContext.strokeStyle = color;
    targetContext.lineWidth = 1.4;
    targetContext.setLineDash([5, 4]);
    targetContext.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
    targetContext.setLineDash([2, 5]);
    targetContext.lineWidth = 0.7;
    targetContext.strokeRect(
      bounds.x + 5,
      bounds.y + 5,
      Math.max(0, bounds.width - 10),
      Math.max(0, bounds.height - 10)
    );
    const labelY = occupied
      ? bounds.y + bounds.height - 9
      : bounds.y + 13;
    drawMonospaceText(
      targetContext,
      occupied ? "SECURED" : `BERTH ${String(index + 1).padStart(2, "0")}`,
      bounds.x + bounds.width / 2,
      labelY,
      {
        size: 9,
        weight: "bold",
        color,
        align: "center",
        baseline: "middle",
      }
    );
    targetContext.restore();
  }
}

function getCurrentZoneState(zone) {
  const phase = zone.phase ?? defaultCurrentPhase;
  const frequency = zone.oscillationFrequency ?? 0;
  const eddyStrength = zone.eddyStrength ?? 0;
  if (
    !Number.isFinite(zone.x)
    || !Number.isFinite(zone.y)
    || !Number.isFinite(zone.radius)
    || zone.radius <= 0
    || !Number.isFinite(zone.vx)
    || !Number.isFinite(zone.vy)
    || !Number.isFinite(frequency)
    || frequency < 0
    || !Number.isFinite(phase)
    || !Number.isFinite(eddyStrength)
  ) {
    throw new TypeError(
      "Current zones require finite coordinates, velocity, phase, and eddyStrength, a positive radius, and non-negative oscillationFrequency."
    );
  }
  const oscillation = Math.sin(phase);
  return {
    x: zone.x,
    y: zone.y,
    radius: zone.radius,
    frequency,
    phase,
    eddyStrength,
    vx: zone.vx * oscillation,
    vy: zone.vy * oscillation,
  };
}

function getCurrentZoneVelocityAt(current, x, y) {
  let vx = current.vx;
  let vy = current.vy;
  const offsetX = x - current.x;
  const offsetY = y - current.y;
  const distance = Math.hypot(offsetX, offsetY);

  if (current.eddyStrength !== 0 && distance > 0 && distance < current.radius) {
    const distanceRatio = distance / current.radius;
    const eddySpeed = current.eddyStrength
      * Math.sin(Math.PI * distanceRatio)
      * (0.85 + 0.15 * Math.sin(current.phase));
    vx -= (offsetY / distance) * eddySpeed;
    vy += (offsetX / distance) * eddySpeed;
  }

  return { vx, vy };
}

function updateCurrentZones(deltaSeconds) {
  for (const zone of gameState.currentzones) {
    const current = getCurrentZoneState(zone);
    zone.phase = (
      (current.phase + Math.PI * 2 * current.frequency * deltaSeconds) % (Math.PI * 2)
      + Math.PI * 2
    ) % (Math.PI * 2);
  }
}

function getCurrentVelocityAt(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new TypeError("Current field sampling requires finite coordinates.");
  }

  let totalWeight = 0;
  let weightedVx = 0;
  let weightedVy = 0;
  for (const zone of gameState.currentzones) {
    const current = getCurrentZoneState(zone);
    const distanceRatio = Math.hypot(x - current.x, y - current.y) / current.radius;
    if (distanceRatio >= 1) {
      continue;
    }

    const edge = distanceRatio * distanceRatio * (3 - 2 * distanceRatio);
    const weight = 1 - edge;
    const velocity = getCurrentZoneVelocityAt(current, x, y);
    totalWeight += weight;
    weightedVx += velocity.vx * weight;
    weightedVy += velocity.vy * weight;
  }

  if (totalWeight === 0) {
    return { vx: 0, vy: 0 };
  }
  const blendScale = 1 / Math.max(1, totalWeight);
  return {
    vx: weightedVx * blendScale,
    vy: weightedVy * blendScale,
  };
}

function traceCurrentStreamline(startX, startY, direction, stepLength, maxSteps) {
  const points = [{ x: startX, y: startY }];
  let x = startX;
  let y = startY;

  for (let step = 0; step < maxSteps; step += 1) {
    const velocity = getCurrentVelocityAt(x, y);
    const speed = Math.hypot(velocity.vx, velocity.vy);
    if (speed < 0.01) {
      break;
    }

    const midpointX = x + (velocity.vx / speed) * direction * stepLength * 0.5;
    const midpointY = y + (velocity.vy / speed) * direction * stepLength * 0.5;
    const midpointVelocity = getCurrentVelocityAt(midpointX, midpointY);
    const midpointSpeed = Math.hypot(midpointVelocity.vx, midpointVelocity.vy);
    if (midpointSpeed < 0.01) {
      break;
    }

    x += (midpointVelocity.vx / midpointSpeed) * direction * stepLength;
    y += (midpointVelocity.vy / midpointSpeed) * direction * stepLength;
    points.push({ x, y });
  }

  return points;
}

function drawCurrentStreamlines(targetContext) {
  const stepLength = 5;
  const maxSteps = Math.min(
    256,
    Math.ceil(Math.hypot(canvasWidth, canvasHeight) / stepLength)
  );

  for (const zone of gameState.currentzones) {
    const current = getCurrentZoneState(zone);
    const hasEddy = Math.abs(current.eddyStrength) > 0.01;
    const speed = Math.max(
      Math.hypot(current.vx, current.vy),
      hasEddy ? Math.abs(current.eddyStrength) * 0.5 : 0
    );
    if (
      speed < 0.01
      || current.x + current.radius < 0
      || current.x - current.radius > canvasWidth
      || current.y + current.radius < 0
      || current.y - current.radius > canvasHeight
    ) {
      continue;
    }

    const perpendicularX = -current.vy / speed;
    const perpendicularY = current.vx / speed;
    const seedSpacing = Math.max(22, Math.min(42, current.radius / 4));
    const seedCount = Math.min(
      11,
      Math.max(hasEddy ? 5 : 3, Math.floor((current.radius * 1.4) / seedSpacing) + 1)
    );
    const streamAlpha = Math.min(0.62, 0.24 + speed * 0.025);
    const dashSpeed = speed * 2;
    for (let index = 0; index < seedCount; index += 1) {
      const offset = ((index / (seedCount - 1)) * 1.4 - 0.7) * current.radius;
      const seedAngle = (index / seedCount) * Math.PI * 2;
      const startX = hasEddy
        ? current.x + Math.cos(seedAngle) * current.radius * 0.55
        : current.x + perpendicularX * offset;
      const startY = hasEddy
        ? current.y + Math.sin(seedAngle) * current.radius * 0.55
        : current.y + perpendicularY * offset;
      const backward = traceCurrentStreamline(startX, startY, -1, stepLength, maxSteps);
      const forward = traceCurrentStreamline(startX, startY, 1, stepLength, maxSteps);
      const points = backward.reverse().concat(forward.slice(1));
      if (points.length < 2) {
        continue;
      }

      targetContext.save();
      targetContext.beginPath();
      targetContext.moveTo(points[0].x, points[0].y);
      for (let index = 1; index < points.length; index += 1) {
        targetContext.lineTo(points[index].x, points[index].y);
      }
      targetContext.strokeStyle = `rgba(49, 92, 102, ${streamAlpha})`;
      targetContext.lineWidth = 1.15;
      targetContext.lineCap = "round";
      targetContext.lineJoin = "round";
      targetContext.setLineDash([2, 8]);
      targetContext.lineDashOffset = -currentStreamlineTime * dashSpeed;
      targetContext.stroke();
      targetContext.restore();
    }
  }
}

function drawCurrentArrow(targetContext, x, y, velocity, spacing) {
  const speed = Math.hypot(velocity.vx, velocity.vy);
  if (speed < 0.01) {
    return;
  }

  const directionX = velocity.vx / speed;
  const directionY = velocity.vy / speed;
  const arrowLength = Math.min(spacing * 0.62, 12 + speed * 0.35);
  const headLength = Math.min(5, arrowLength * 0.32);
  const angle = Math.atan2(directionY, directionX);
  const endX = x + directionX * arrowLength;
  const endY = y + directionY * arrowLength;
  targetContext.save();
  targetContext.strokeStyle = "rgba(49, 92, 102, 0.58)";
  targetContext.fillStyle = "rgba(49, 92, 102, 0.68)";
  targetContext.lineWidth = 1.25;
  targetContext.beginPath();
  targetContext.moveTo(x, y);
  targetContext.lineTo(endX, endY);
  targetContext.stroke();
  targetContext.beginPath();
  targetContext.moveTo(endX, endY);
  targetContext.lineTo(
    endX - Math.cos(angle - 0.55) * headLength,
    endY - Math.sin(angle - 0.55) * headLength
  );
  targetContext.lineTo(
    endX - Math.cos(angle + 0.55) * headLength,
    endY - Math.sin(angle + 0.55) * headLength
  );
  targetContext.closePath();
  targetContext.fill();
  targetContext.restore();
}

function drawCurrentZones(targetContext) {
  for (const zone of gameState.currentzones) {
    const current = getCurrentZoneState(zone);
    targetContext.save();
    targetContext.beginPath();
    targetContext.arc(current.x, current.y, current.radius, 0, Math.PI * 2);
    targetContext.fillStyle = "rgba(62, 111, 121, 0.045)";
    targetContext.fill();
    targetContext.strokeStyle = "rgba(49, 92, 102, 0.34)";
    targetContext.lineWidth = 1;
    targetContext.setLineDash([3, 7]);
    targetContext.stroke();
    targetContext.restore();

    const spacing = Math.max(28, current.radius / 3);
    const extent = Math.floor(current.radius / spacing);
    const hasEddy = Math.abs(current.eddyStrength) > 0.01;
    if (Math.hypot(current.vx, current.vy) < 0.01 && !hasEddy) {
      continue;
    }

    if (hasEddy && Math.hypot(current.vx, current.vy) < 0.01) {
      for (let index = 0; index < 8; index += 1) {
        const angle = (index / 8) * Math.PI * 2;
        const x = current.x + Math.cos(angle) * current.radius * 0.55;
        const y = current.y + Math.sin(angle) * current.radius * 0.55;
        const velocity = getCurrentZoneVelocityAt(current, x, y);
        drawCurrentArrow(targetContext, x, y, velocity, spacing);
      }
      continue;
    }

    for (let column = -extent; column <= extent; column += 1) {
      for (let row = -extent; row <= extent; row += 1) {
        const x = current.x + column * spacing;
        const y = current.y + row * spacing;
        if (Math.hypot(x - current.x, y - current.y) >= current.radius * 0.86) {
          continue;
        }

        const velocity = getCurrentZoneVelocityAt(current, x, y);
        drawCurrentArrow(targetContext, x, y, velocity, spacing);
      }
    }
  }
}

function applyPassiveBackdrive(capstan, extension, effectiveChainLength, deltaSeconds) {
  const rate = capstan.passiveBackdriveRate;
  if (rate === undefined) {
    return extension;
  }

  const accumulator = capstan.backdriveAccumulator ?? 0;
  if (
    !Number.isFinite(rate)
    || rate < 0
    || !Number.isFinite(accumulator)
    || accumulator < 0
  ) {
    throw new TypeError("Capstan passiveBackdriveRate and accumulator must be non-negative finite numbers.");
  }
  if (
    rate === 0
    || ensurePawlEngaged(capstan)
    || Math.cos(gameState.ambienttemperaturephase) >= 0
    || extension <= 0
  ) {
    capstan.backdriveAccumulator = 0;
    return extension;
  }

  const takeUpPerTooth = capstan.chainTakeUpPerTooth ?? 5;
  if (!Number.isFinite(takeUpPerTooth) || takeUpPerTooth <= 0) {
    throw new TypeError("Capstan chain take-up must be a positive finite number.");
  }
  const totalBackdrive = accumulator + rate * deltaSeconds;
  const teeth = Math.floor(totalBackdrive / takeUpPerTooth);
  capstan.backdriveAccumulator = totalBackdrive - teeth * takeUpPerTooth;
  if (teeth === 0) {
    return extension;
  }

  const expansionFactor = effectiveChainLength / capstan.chainLength;
  const toothCount = getCapstanToothCount(capstan);
  const rotation = capstan.rotation ?? 0;
  if (!Number.isFinite(expansionFactor) || expansionFactor <= 0 || !Number.isFinite(rotation)) {
    throw new TypeError("Passive capstan backdrive requires finite rotation and a positive chain expansion factor.");
  }
  capstan.chainLength += (teeth * takeUpPerTooth) / expansionFactor;
  capstan.rotation = (
    (rotation - (Math.PI * 2 * teeth) / toothCount) % (Math.PI * 2) + Math.PI * 2
  ) % (Math.PI * 2);
  setChainMotion(capstan, -1);
  return Math.max(0, extension - teeth * takeUpPerTooth);
}

function updateCapstanHaul(capstan, deltaSeconds) {
  const previousTension = capstan.chainTension ?? 0;
  updateCapstanSoundTimers(capstan, deltaSeconds);
  const slipTimer = capstan.pawlSlipTimer ?? 0;
  if (!Number.isFinite(slipTimer) || slipTimer < 0) {
    throw new TypeError("Capstan pawlSlipTimer must be a non-negative finite number.");
  }
  capstan.pawlSlipTimer = Math.max(0, slipTimer - deltaSeconds);

  const barge = getAssignedBarge(capstan);
  if (!barge) {
    capstan.chainTension = 0;
    capstan.haulTorque = 0;
    return;
  }
  if (isBargeDocked(barge)) {
    capstan.chainTension = 0;
    capstan.haulTorque = 0;
    barge.forceX = 0;
    barge.forceY = 0;
    return;
  }

  const { distance, effectiveChainLength } = ensureChainLength(capstan, barge);
  const chainPhase = capstan.chainPhase ?? 0;
  const chainMotion = capstan.chainMotion ?? 0;
  const chainMotionDirection = capstan.chainMotionDirection ?? 1;
  const chainStiffness = capstan.chainStiffness ?? 18;
  const maxHaulForce = capstan.maxHaulForce ?? 1600;
  const pawlSlipThreshold = getPawlSlipThreshold(capstan);
  const forceX = barge.forceX ?? 0;
  const forceY = barge.forceY ?? 0;

  if (
    !Number.isFinite(chainPhase)
    || !Number.isFinite(chainMotion)
    || chainMotion < 0
    || ![1, -1].includes(chainMotionDirection)
    || !Number.isFinite(chainStiffness)
    || chainStiffness <= 0
    || !Number.isFinite(maxHaulForce)
    || maxHaulForce <= 0
    || !Number.isFinite(pawlSlipThreshold)
    || !Number.isFinite(forceX)
    || !Number.isFinite(forceY)
  ) {
    throw new TypeError("Capstan chain motion and haul force parameters must be valid finite values.");
  }

  capstan.chainPhase = ((chainPhase + chainMotionDirection * chainMotion * deltaSeconds) % 1 + 1) % 1;
  capstan.chainMotion = chainMotion * Math.exp(-4 * deltaSeconds);

  let extension = distance - effectiveChainLength;
  if (extension <= 0) {
    if (capstan.passiveBackdriveRate !== undefined) {
      capstan.backdriveAccumulator = 0;
    }
    capstan.chainTension = 0;
    capstan.haulTorque = 0;
    return;
  }

  extension = applyPassiveBackdrive(capstan, extension, effectiveChainLength, deltaSeconds);
  if (extension <= 0) {
    capstan.chainTension = 0;
    capstan.haulTorque = 0;
    return;
  }

  const azimuthRadians = (capstan.haulingAzimuth * Math.PI) / 180;
  const tension = Math.min(maxHaulForce, extension * chainStiffness);
  capstan.chainTension = tension;
  capstan.haulTorque = tension * (capstan.radius ?? 34);
  updateTensionSound(capstan, previousTension, tension);
  barge.forceX = forceX - Math.sin(azimuthRadians) * tension;
  barge.forceY = forceY + Math.cos(azimuthRadians) * tension;
}

function evaluateBearingSafety(capstan) {
  const barge = getAssignedBarge(capstan);
  if (!barge || isBargeDocked(barge)) {
    return false;
  }
  const azimuthRadians = (capstan.haulingAzimuth * Math.PI) / 180;
  const haulDirX = -Math.sin(azimuthRadians);
  const haulDirY = Math.cos(azimuthRadians);
  const probeRadius = (barge.collisionRadius ?? 18) * 0.85;

  for (const stepDist of [36, 72, 108]) {
    const px = barge.x + haulDirX * stepDist;
    const py = barge.y + haulDirY * stepDist;

    for (const shoal of gameState.shoals) {
      if (findCircleShoalCollision(px, py, probeRadius, shoal)) {
        return true;
      }
    }
    for (const danger of gameState.dangerZones) {
      if (Math.hypot(px - danger.x, py - danger.y) < danger.radius + probeRadius * 0.5) {
        return true;
      }
    }
    for (const obs of gameState.movingObstacles) {
      if (Math.hypot(px - obs.x, py - obs.y) < obs.radius + probeRadius) {
        return true;
      }
    }
  }
  return false;
}

function drawBearingIndicator(targetContext, capstan) {
  const { x, y } = capstan;
  const radius = capstan.radius ?? 34;
  const azimuth = capstan.haulingAzimuth;
  const distance = capstan.haulDistance ?? radius * 4;

  if (
    !Number.isFinite(azimuth)
    || azimuth < 0
    || azimuth >= 360
    || !Number.isFinite(distance)
    || distance <= 0
  ) {
    throw new TypeError("Active capstans require an azimuth from 0 to 359.999... degrees and a positive haul distance.");
  }

  const bearingRadians = (azimuth * Math.PI) / 180;
  const needleRadians = (
    azimuth + getStormMagneticDriftDegrees()
  ) * Math.PI / 180;
  const directionX = Math.sin(bearingRadians);
  const directionY = -Math.cos(bearingRadians);
  const endpointX = x + directionX * distance;
  const endpointY = y + directionY * distance;
  const arcRadius = radius * 1.65;
  const arcStart = -Math.PI / 2;
  const arcEnd = arcStart + bearingRadians;

  // Draw crisp N, E, S, W cardinal compass markers around the active capstan
  const cardinalRadius = arcRadius + 15;
  const cardinals = [
    { label: "N", angle: -Math.PI / 2, color: "#8f3f2d" },
    { label: "E", angle: 0, color: chartStyle.sepiaInk },
    { label: "S", angle: Math.PI / 2, color: chartStyle.sepiaInk },
    { label: "W", angle: Math.PI, color: chartStyle.sepiaInk },
  ];
  for (const cardinal of cardinals) {
    drawSerifText(
      targetContext,
      cardinal.label,
      x + Math.cos(cardinal.angle) * cardinalRadius,
      y + Math.sin(cardinal.angle) * cardinalRadius,
      {
        size: 10,
        weight: "bold",
        color: cardinal.color,
        align: "center",
        baseline: "middle",
      }
    );
  }

  targetContext.beginPath();
  targetContext.arc(x, y, arcRadius, arcStart, arcEnd);
  strokeInk(targetContext, chartStyle.brass, 1.5);

  const arcEndX = x + Math.cos(arcEnd) * arcRadius;
  const arcEndY = y + Math.sin(arcEnd) * arcRadius;
  const tangentX = -Math.sin(arcEnd);
  const tangentY = Math.cos(arcEnd);
  const arrowSize = Math.max(4, radius * 0.12);
  targetContext.beginPath();
  targetContext.moveTo(arcEndX, arcEndY);
  targetContext.lineTo(
    arcEndX - tangentX * arrowSize + Math.cos(arcEnd) * arrowSize * 0.45,
    arcEndY - tangentY * arrowSize + Math.sin(arcEnd) * arrowSize * 0.45
  );
  targetContext.moveTo(arcEndX, arcEndY);
  targetContext.lineTo(
    arcEndX - tangentX * arrowSize - Math.cos(arcEnd) * arrowSize * 0.45,
    arcEndY - tangentY * arrowSize - Math.sin(arcEnd) * arrowSize * 0.45
  );
  strokeInk(targetContext, chartStyle.brass, 1.2);

  const bearingHazard = evaluateBearingSafety(capstan);

  drawProjectionLine(
    targetContext,
    x,
    y,
    endpointX,
    endpointY,
    {
      color: bearingHazard ? "rgba(166, 54, 43, 0.85)" : "rgba(91, 62, 34, 0.62)",
      width: bearingHazard ? 1.8 : 1.1,
    }
  );

  targetContext.save();
  targetContext.translate(x, y);
  targetContext.rotate(needleRadians);
  const needleLength = Math.min(distance, radius * 1.7);
  const needleWidth = radius * 0.12;
  targetContext.beginPath();
  targetContext.moveTo(0, -needleLength);
  targetContext.lineTo(-needleWidth, -needleLength * 0.38);
  targetContext.lineTo(0, 0);
  targetContext.closePath();
  fillBrass(targetContext, "#8f3f2d");
  targetContext.beginPath();
  targetContext.moveTo(0, -needleLength);
  targetContext.lineTo(needleWidth, -needleLength * 0.38);
  targetContext.lineTo(0, 0);
  targetContext.closePath();
  fillBrass(targetContext, "#e0bd78");
  targetContext.beginPath();
  targetContext.moveTo(0, 0);
  targetContext.lineTo(0, needleLength * 0.32);
  strokeInk(targetContext, chartStyle.sepiaInk, needleWidth * 0.55);
  targetContext.restore();

  targetContext.beginPath();
  targetContext.arc(endpointX, endpointY, 2.5, 0, Math.PI * 2);
  fillBrass(targetContext, chartStyle.brass);

  const labelAngle = arcStart + bearingRadians / 2;
  const labelRadius = arcRadius + 12;
  const labelText = bearingHazard
    ? `AZ ${String(azimuth).padStart(3, "0")}° HAZARD`
    : `AZ ${String(azimuth).padStart(3, "0")}°`;
  drawMonospaceText(
    targetContext,
    labelText,
    x + Math.cos(labelAngle) * labelRadius,
    y + Math.sin(labelAngle) * labelRadius,
    {
      size: 10,
      weight: "bold",
      color: bearingHazard ? "#8f3f2d" : chartStyle.sepiaInk,
      align: "center",
      baseline: "middle",
    }
  );
}

function getActiveCapstan() {
  const index = gameState.activecapstanindex;
  if (index === -1) {
    return null;
  }
  if (!Number.isInteger(index) || index < 0 || index >= gameState.capstans.length) {
    throw new RangeError("activecapstanindex must refer to an existing capstan or be -1.");
  }
  return gameState.capstans[index];
}

function selectCapstan(index) {
  if (!Number.isInteger(index) || index < 0 || index >= gameState.capstans.length) {
    throw new RangeError("Capstan selection must refer to an existing capstan.");
  }
  if (pointerCrank && pointerCrank.capstanIndex !== index) {
    pointerCrank = null;
    canvas.style.cursor = "";
  }

  const capstan = gameState.capstans[index];
  gameState.activecapstanindex = index;
  capstan.haulingAzimuth = capstan.haulingAzimuth ?? 0;
  ensurePawlEngaged(capstan);
}

function cycleCapstanSelection(direction) {
  const count = gameState.capstans.length;
  if (count === 0) {
    return;
  }

  let nextIndex;
  if (gameState.activecapstanindex === -1) {
    nextIndex = direction > 0 ? 0 : count - 1;
  } else {
    if (
      !Number.isInteger(gameState.activecapstanindex)
      || gameState.activecapstanindex < 0
      || gameState.activecapstanindex >= count
    ) {
      throw new RangeError("activecapstanindex must refer to an existing capstan or be -1.");
    }
    nextIndex = (gameState.activecapstanindex + direction + count) % count;
  }
  selectCapstan(nextIndex);
}

function getCapstanToothCount(capstan) {
  const toothCount = capstan.toothCount ?? 16;
  if (!Number.isInteger(toothCount) || toothCount < 8) {
    throw new TypeError("Capstan toothCount must be an integer of at least 8.");
  }
  return toothCount;
}

function getAssignedBarge(capstan) {
  const bargeIndex = capstan.assignedBargeIndex;
  if (bargeIndex === undefined || bargeIndex === -1) {
    return null;
  }
  if (!Number.isInteger(bargeIndex) || bargeIndex < 0 || bargeIndex >= gameState.barges.length) {
    throw new RangeError("assignedBargeIndex must refer to an existing barge or be -1.");
  }
  return gameState.barges[bargeIndex];
}

function ensureChainLength(capstan, barge) {
  const dx = barge.x - capstan.x;
  const dy = barge.y - capstan.y;
  if (![capstan.x, capstan.y, barge.x, barge.y].every(Number.isFinite)) {
    throw new TypeError("Linked capstans and barges require finite coordinates.");
  }

  const distance = Math.hypot(dx, dy);
  if (capstan.chainLength === undefined) {
    capstan.chainLength = distance + Math.max(16, distance * 0.08);
  }
  if (!Number.isFinite(capstan.chainLength) || capstan.chainLength <= 0) {
    throw new TypeError("Capstan chainLength must be a positive finite number.");
  }
  const temperatureDelta = gameState.ambienttemp - ambientTemperatureMean;
  const expansionFactor = 1 + temperatureDelta * chainThermalExpansionCoefficient;
  if (!Number.isFinite(expansionFactor) || expansionFactor <= 0) {
    throw new RangeError("Ambient temperature produces an invalid chain expansion factor.");
  }

  if (capstan.haulingAzimuth === undefined) {
    capstan.haulingAzimuth = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
  }
  if (!Number.isFinite(capstan.haulingAzimuth) || capstan.haulingAzimuth < 0 || capstan.haulingAzimuth >= 360) {
    throw new TypeError("Linked capstan haulingAzimuth must be between 0 and 360 degrees.");
  }
  return {
    distance,
    chainLength: capstan.chainLength,
    effectiveChainLength: capstan.chainLength * expansionFactor,
  };
}

function getPawlSlipThreshold(capstan) {
  const maxHaulForce = capstan.maxHaulForce ?? 1600;
  const threshold = capstan.pawlSlipThreshold ?? maxHaulForce * 0.75;
  if (
    !Number.isFinite(maxHaulForce)
    || maxHaulForce <= 0
    || !Number.isFinite(threshold)
    || threshold <= 0
    || threshold > maxHaulForce
  ) {
    throw new TypeError("Capstan pawl slip threshold must be positive and no greater than maxHaulForce.");
  }
  return threshold;
}

function drawCapstanChain(targetContext, capstan) {
  const barge = getAssignedBarge(capstan);
  if (!barge) {
    return;
  }

  const { distance, effectiveChainLength } = ensureChainLength(capstan, barge);
  const slack = Math.max(0, effectiveChainLength - distance);
  const tension = capstan.chainTension ?? 0;
  if (!Number.isFinite(tension) || tension < 0) {
    throw new TypeError("Capstan chainTension must be a non-negative finite number.");
  }
  const slipping = (capstan.pawlSlipTimer ?? 0) > 0;
  const redZone = slipping || tension >= getPawlSlipThreshold(capstan);
  const controlX = (capstan.x + barge.x) / 2;
  const sag = Math.min(42, slack * 0.55);
  const controlY = (capstan.y + barge.y) / 2 + sag;
  const curvePoint = (t) => {
    const inverse = 1 - t;
    return {
      x: inverse * inverse * capstan.x + 2 * inverse * t * controlX + t * t * barge.x,
      y: inverse * inverse * capstan.y + 2 * inverse * t * controlY + t * t * barge.y,
    };
  };

  let curveLength = 0;
  let previousPoint = curvePoint(0);
  for (let i = 1; i <= 24; i += 1) {
    const point = curvePoint(i / 24);
    curveLength += Math.hypot(point.x - previousPoint.x, point.y - previousPoint.y);
    previousPoint = point;
  }

  const linkCount = Math.min(300, Math.max(2, Math.floor(curveLength / 8)));
  const rawPhase = capstan.chainPhase ?? 0;
  if (!Number.isFinite(rawPhase)) {
    throw new TypeError("Capstan chainPhase must be a finite number.");
  }
  const phase = ((rawPhase % 1) + 1) % 1;

  targetContext.save();
  targetContext.beginPath();
  targetContext.moveTo(capstan.x, capstan.y);
  targetContext.quadraticCurveTo(controlX, controlY, barge.x, barge.y);
  targetContext.strokeStyle = redZone ? "rgba(166, 54, 43, 0.88)" : "rgba(64, 53, 39, 0.62)";
  targetContext.lineWidth = redZone ? 2 : 1.4;
  if (slipping) {
    targetContext.shadowColor = "rgba(190, 53, 40, 0.9)";
    targetContext.shadowBlur = 9;
  }
  targetContext.stroke();
  targetContext.shadowBlur = 0;

  for (let i = 0; i < linkCount; i += 1) {
    const t = ((i + 0.5 + phase) % linkCount) / linkCount;
    const point = curvePoint(t);
    const tangentX = 2 * (1 - t) * (controlX - capstan.x) + 2 * t * (barge.x - controlX);
    const tangentY = 2 * (1 - t) * (controlY - capstan.y) + 2 * t * (barge.y - controlY);
    const angle = Math.atan2(tangentY, tangentX);

    targetContext.beginPath();
    targetContext.ellipse(point.x, point.y, 4.2, 2.2, angle, 0, Math.PI * 2);
    fillBrass(
      targetContext,
      redZone ? (i % 2 === 0 ? "#a43f34" : "#d16a4e") : (i % 2 === 0 ? "#8f7855" : "#b39a6f")
    );
    strokeInk(targetContext, redZone ? "#6d2b24" : "rgba(58, 46, 31, 0.82)", 0.7);
  }

  targetContext.restore();
}

function setChainMotion(capstan, direction) {
  const motion = capstan.chainMotion ?? 0;
  if (!Number.isFinite(motion) || motion < 0) {
    throw new TypeError("Capstan chainMotion must be a non-negative finite number.");
  }
  capstan.chainMotion = Math.max(motion, 3.5);
  capstan.chainMotionDirection = direction;
}

function adjustChainLength(capstan, amount) {
  const barge = getAssignedBarge(capstan);
  if (!barge) {
    return;
  }
  const { distance, chainLength, effectiveChainLength } = ensureChainLength(capstan, barge);
  let takeUpPerTooth = capstan.chainTakeUpPerTooth ?? 5;
  const minimumLength = capstan.minimumChainLength ?? 8;
  if (
    amount < 0
    && gameState.ambienttemp > ambientTemperatureMean
    && effectiveChainLength > distance
  ) {
    takeUpPerTooth *= expandedChainTakeUpMultiplier;
  }
  if (
    !Number.isFinite(takeUpPerTooth)
    || takeUpPerTooth <= 0
    || !Number.isFinite(minimumLength)
    || minimumLength <= 0
  ) {
    throw new TypeError("Capstan chain take-up and minimum length must be positive finite numbers.");
  }

  capstan.chainLength = amount < 0
    ? Math.max(minimumLength, chainLength - takeUpPerTooth)
    : chainLength + takeUpPerTooth;
  setChainMotion(capstan, amount < 0 ? 1 : -1);
}

function triggerPawlSlip(capstan) {
  const toothCount = getCapstanToothCount(capstan);
  const rotation = capstan.rotation ?? 0;
  if (!Number.isFinite(rotation)) {
    throw new TypeError("Capstan rotation must be a finite number.");
  }

  const barge = getAssignedBarge(capstan);
  if (barge) {
    const { distance, chainLength, effectiveChainLength } = ensureChainLength(capstan, barge);
    const takeUpPerTooth = capstan.chainTakeUpPerTooth ?? 5;
    if (!Number.isFinite(takeUpPerTooth) || takeUpPerTooth <= 0) {
      throw new TypeError("Capstan chain take-up must be a positive finite number.");
    }
    const expansionFactor = effectiveChainLength / chainLength;
    const extension = Math.max(0, distance - effectiveChainLength);
    const releaseDistance = Math.max(takeUpPerTooth * 2, extension + takeUpPerTooth * 1.5);
    capstan.chainLength += releaseDistance / expansionFactor;
  }

  capstan.rotation = (
    (rotation - (Math.PI * 4) / toothCount) % (Math.PI * 2) + Math.PI * 2
  ) % (Math.PI * 2);
  capstan.chainTension = 0;
  capstan.pawlSlipTimer = 0.65;
  setChainMotion(capstan, -1);
  capstan.chainMotion = Math.max(capstan.chainMotion, 8);
  spawnPawlSlipSparks(capstan);
}

function crankCapstan(capstan) {
  const toothCount = getCapstanToothCount(capstan);
  const tension = capstan.chainTension ?? 0;
  const slipTimer = capstan.pawlSlipTimer ?? 0;
  if (!Number.isFinite(tension) || tension < 0 || !Number.isFinite(slipTimer) || slipTimer < 0) {
    throw new TypeError("Capstan chain tension and pawl slip timer must be non-negative finite numbers.");
  }
  if (slipTimer > 0) {
    return false;
  }
  if (ensurePawlEngaged(capstan) && tension >= getPawlSlipThreshold(capstan)) {
    triggerPawlSlip(capstan);
    playPawlClank(false);
    return false;
  }

  const rotation = capstan.rotation ?? 0;
  if (!Number.isFinite(rotation)) {
    throw new TypeError("Capstan rotation must be a finite number.");
  }
  capstan.rotation = (rotation + (Math.PI * 2) / toothCount) % (Math.PI * 2);
  adjustChainLength(capstan, -1);
  playRatchetClick();
  return true;
}

function queueCrankInput(capstanIndex) {
  if (
    !Number.isInteger(capstanIndex)
    || capstanIndex < 0
    || capstanIndex >= gameState.capstans.length
  ) {
    throw new RangeError("Buffered crank input must target an existing capstan.");
  }
  if (pendingCrankInputs.length >= crankInputBufferCapacity) {
    return false;
  }
  pendingCrankInputs.push(capstanIndex);
  return true;
}

function discardBufferedCranks(capstanIndex) {
  for (let index = pendingCrankInputs.length - 1; index >= 0; index -= 1) {
    if (pendingCrankInputs[index] === capstanIndex) {
      pendingCrankInputs.splice(index, 1);
    }
  }
}

function processCrankInputBuffer(deltaSeconds) {
  if (pendingCrankInputs.length === 0) {
    crankInputCooldown = 0;
    return;
  }
  crankInputCooldown = Math.max(0, crankInputCooldown - deltaSeconds);
  if (crankInputCooldown > 0) {
    return;
  }

  const capstanIndex = pendingCrankInputs.shift();
  const capstan = gameState.capstans[capstanIndex];
  if (!capstan) {
    return;
  }
  if ((capstan.pawlSlipTimer ?? 0) > 0) {
    discardBufferedCranks(capstanIndex);
  } else {
    crankCapstan(capstan);
    if ((capstan.pawlSlipTimer ?? 0) > 0) {
      discardBufferedCranks(capstanIndex);
    }
  }
  crankInputCooldown = crankInputIntervalSeconds;
}

function unwindCapstan(capstan) {
  if (ensurePawlEngaged(capstan)) {
    return false;
  }
  const toothCount = getCapstanToothCount(capstan);
  const rotation = capstan.rotation ?? 0;
  if (!Number.isFinite(rotation)) {
    throw new TypeError("Capstan rotation must be a finite number.");
  }
  capstan.rotation = (rotation - (Math.PI * 2) / toothCount + Math.PI * 2) % (Math.PI * 2);
  adjustChainLength(capstan, 1);
  return true;
}

function handleKeyDown(event) {
  const lowerKey = event.key.toLowerCase();

  if (lowerKey === "m" && !event.repeat) {
    event.preventDefault();
    toggleSoundMute();
    return;
  }

  if (gameState.gamestate === "start") {
    if (!event.repeat && (event.key === "Enter" || event.code === "Space" || event.key === " ")) {
      event.preventDefault();
      startGame(selectedStartLevel);
    }
    return;
  }

  if (gameState.gamestate === "level-intro") {
    if (!event.repeat && (event.key === "Enter" || event.code === "Space" || event.key === " ")) {
      event.preventDefault();
      beginLevelPlayFromIntro();
    }
    return;
  }

  if (
    (lowerKey === "p" || event.key === "Escape")
    && !event.repeat
    && (gameState.gamestate === "playing" || gameState.gamestate === "paused")
  ) {
    event.preventDefault();
    togglePause();
    return;
  }

  if (lowerKey === "r" && !event.repeat && gameState.gamestate !== "start") {
    event.preventDefault();
    restartLevel();
    return;
  }

  if (gameState.gamestate !== "playing") {
    if (event.repeat) {
      return;
    }
    if (lowerKey === "n" && gameState.gamestate === "chart-cleared") {
      event.preventDefault();
      advanceLevel();
    }
    return;
  }

  if (event.key === "Tab") {
    if (gameState.capstans.length === 0) {
      return;
    }
    event.preventDefault();
    if (!event.repeat) {
      cycleCapstanSelection(event.shiftKey ? -1 : 1);
    }
    return;
  }

  if (event.key >= "1" && event.key <= "9") {
    const index = Number(event.key) - 1;
    if (index < gameState.capstans.length) {
      event.preventDefault();
      if (!event.repeat) {
        selectCapstan(index);
      }
    }
    return;
  }

  const key = event.key.toLowerCase();
  const aimStep = key === "w" || event.key === "ArrowUp"
    ? -azimuthStepDegrees
    : key === "s" || event.key === "ArrowDown"
      ? azimuthStepDegrees
      : 0;
  const crank = key === "d" || event.key === "ArrowRight";
  const togglePawl = event.code === "Space" || event.key === " ";

  if (aimStep === 0 && !crank && !togglePawl) {
    return;
  }

  unlockSoundAudio();
  event.preventDefault();
  if (togglePawl && event.repeat) {
    return;
  }

  if (gameState.activecapstanindex === -1 && gameState.capstans.length === 1) {
    selectCapstan(0);
  }

  const capstan = getActiveCapstan();
  if (!capstan) {
    return;
  }

  ensurePawlEngaged(capstan);
  if (togglePawl) {
    capstan.pawlEngaged = !capstan.pawlEngaged;
    playPawlClank(capstan.pawlEngaged);
    if (pointerCrank && pointerCrank.capstanIndex === gameState.activecapstanindex) {
      pointerCrank.accumulatedAngle = 0;
    }
    return;
  }

  if (aimStep !== 0) {
    const currentAzimuth = capstan.haulingAzimuth ?? 0;
    if (!Number.isFinite(currentAzimuth)) {
      throw new TypeError("Capstan haulingAzimuth must be a finite number.");
    }
    capstan.haulingAzimuth = ((currentAzimuth + aimStep) % 360 + 360) % 360;
    return;
  }

  queueCrankInput(gameState.activecapstanindex);
}

function findCapstanAt(x, y) {
  let closestIndex = -1;
  let closestDistance = Infinity;

  for (let index = 0; index < gameState.capstans.length; index += 1) {
    const capstan = gameState.capstans[index];
    const radius = capstan.radius ?? 34;
    if (
      !Number.isFinite(capstan.x)
      || !Number.isFinite(capstan.y)
      || !Number.isFinite(radius)
      || radius <= 0
    ) {
      throw new TypeError("Capstans require finite coordinates and a positive radius.");
    }

    const distance = Math.hypot(x - capstan.x, y - capstan.y);
    const hitRadius = radius * 1.9;
    if (distance <= hitRadius && distance < closestDistance) {
      closestDistance = distance;
      closestIndex = index;
    }
  }

  return closestIndex;
}

function pointerPosition(event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: event.clientX - bounds.left,
    y: event.clientY - bounds.top,
  };
}

let pointerCrank = null;

function handlePointerDown(event) {
  if (gameState.gamestate !== "playing") {
    return;
  }

  if (pointerCrank || (event.pointerType === "mouse" && event.button !== 0)) {
    return;
  }

  const position = pointerPosition(event);
  const capstanIndex = findCapstanAt(position.x, position.y);
  if (capstanIndex === -1) {
    return;
  }

  unlockSoundAudio();
  event.preventDefault();
  const capstan = gameState.capstans[capstanIndex];
  selectCapstan(capstanIndex);
  const distance = Math.hypot(position.x - capstan.x, position.y - capstan.y);
  pointerCrank = {
    pointerId: event.pointerId,
    capstanIndex,
    lastAngle: distance < capstan.radius * 0.35
      ? null
      : Math.atan2(position.y - capstan.y, position.x - capstan.x),
    accumulatedAngle: 0,
  };
  gameState.activecapstanindex = capstanIndex;
  canvas.setPointerCapture(event.pointerId);
  canvas.style.cursor = "grabbing";
}

function handlePointerMove(event) {
  if (gameState.gamestate !== "playing") {
    return;
  }

  if (!pointerCrank) {
    const position = pointerPosition(event);
    canvas.style.cursor = findCapstanAt(position.x, position.y) === -1 ? "" : "grab";
    return;
  }
  if (event.pointerId !== pointerCrank.pointerId) {
    return;
  }

  event.preventDefault();
  const capstan = gameState.capstans[pointerCrank.capstanIndex];
  if (!capstan) {
    pointerCrank = null;
    canvas.style.cursor = "";
    return;
  }

  const position = pointerPosition(event);
  const deltaX = position.x - capstan.x;
  const deltaY = position.y - capstan.y;
  if (Math.hypot(deltaX, deltaY) < capstan.radius * 0.35) {
    pointerCrank.lastAngle = null;
    return;
  }

  const angle = Math.atan2(deltaY, deltaX);
  if (pointerCrank.lastAngle === null) {
    pointerCrank.lastAngle = angle;
    return;
  }

  let angleDelta = angle - pointerCrank.lastAngle;
  if (angleDelta > Math.PI) {
    angleDelta -= Math.PI * 2;
  } else if (angleDelta < -Math.PI) {
    angleDelta += Math.PI * 2;
  }
  pointerCrank.lastAngle = angle;

  pointerCrank.accumulatedAngle += angleDelta;
  const ratchetStep = (Math.PI * 2) / getCapstanToothCount(capstan);
  while (pointerCrank.accumulatedAngle >= ratchetStep) {
    if (!crankCapstan(capstan)) {
      pointerCrank.accumulatedAngle = 0;
      break;
    }
    pointerCrank.accumulatedAngle -= ratchetStep;
  }
  while (pointerCrank.accumulatedAngle <= -ratchetStep) {
    if (!unwindCapstan(capstan)) {
      pointerCrank.accumulatedAngle = 0;
      break;
    }
    pointerCrank.accumulatedAngle += ratchetStep;
  }
}

function endPointerCrank(event) {
  if (pointerCrank && event.pointerId === pointerCrank.pointerId) {
    pointerCrank = null;
    canvas.style.cursor = "";
  }
}

let canvasWidth = 0;
let canvasHeight = 0;
let canvasPixelRatio = 0;
let backgroundCanvas = null;
let previousTime = 0;
let accumulator = 0;
let currentStreamlineTime = 0;
let stormJitterTime = 0;
let levelSnapshot = null;

function createGrainTile(pixelRatio) {
  const tileSize = 128;
  const tile = document.createElement("canvas");
  tile.width = Math.round(tileSize * pixelRatio);
  tile.height = Math.round(tileSize * pixelRatio);

  const tileContext = tile.getContext("2d");
  if (!tileContext) {
    throw new Error("Unable to create the parchment grain texture.");
  }
  tileContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

  let seed = 2463534242;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let i = 0; i < 1800; i += 1) {
    const shade = random() < 0.7 ? "82, 58, 32" : "255, 249, 224";
    tileContext.fillStyle = `rgba(${shade}, ${0.06 + random() * 0.12})`;
    tileContext.fillRect(random() * tileSize, random() * tileSize, 0.6, 0.6);
  }

  tileContext.lineWidth = 0.5;
  for (let i = 0; i < 100; i += 1) {
    const x = random() * tileSize;
    const y = random() * tileSize;
    tileContext.strokeStyle = `rgba(104, 76, 43, ${0.025 + random() * 0.035})`;
    tileContext.beginPath();
    tileContext.moveTo(x, y);
    tileContext.lineTo(x + 1 + random() * 4, y + random() * 0.6);
    tileContext.stroke();
  }

  return tile;
}

function drawRhumbLines(backgroundContext, centerX, centerY, inset, width, height) {
  const halfWidth = width / 2 - inset;
  const halfHeight = height / 2 - inset;

  backgroundContext.save();
  backgroundContext.beginPath();
  backgroundContext.rect(inset, inset, width - inset * 2, height - inset * 2);
  backgroundContext.clip();

  for (let i = 0; i < 16; i += 1) {
    const angle = (Math.PI * i) / 16;
    const directionX = Math.cos(angle);
    const directionY = Math.sin(angle);
    const distance = Math.min(
      halfWidth / Math.abs(directionX),
      halfHeight / Math.abs(directionY)
    );

    drawProjectionLine(
      backgroundContext,
      centerX - directionX * distance,
      centerY - directionY * distance,
      centerX + directionX * distance,
      centerY + directionY * distance,
      {
        color: i % 4 === 0
          ? "rgba(101, 69, 39, 0.17)"
          : "rgba(101, 69, 39, 0.09)",
        width: i % 4 === 0 ? 0.9 : 0.65,
      }
    );
  }

  backgroundContext.restore();
}

function drawCompassRose(backgroundContext, centerX, centerY, radius) {
  backgroundContext.save();
  backgroundContext.translate(centerX, centerY);
  backgroundContext.lineJoin = "round";

  const points = [];
  for (let i = 0; i < 32; i += 1) {
    const pointRadius = i % 4 === 0
      ? radius
      : i % 4 === 2
        ? radius * 0.62
        : radius * 0.28;
    const angle = -Math.PI / 2 + (Math.PI * i) / 16;
    points.push({
      x: Math.cos(angle) * pointRadius,
      y: Math.sin(angle) * pointRadius,
    });
  }

  for (let i = 0; i < points.length; i += 1) {
    const current = points[i];
    const next = points[(i + 1) % points.length];
    backgroundContext.beginPath();
    backgroundContext.moveTo(0, 0);
    backgroundContext.lineTo(current.x, current.y);
    backgroundContext.lineTo(next.x, next.y);
    backgroundContext.closePath();
    fillBrass(
      backgroundContext,
      i % 2 === 0 ? chartStyle.brassWash : chartStyle.brassLightWash
    );
    strokeInk(backgroundContext, chartStyle.sepiaFine, 0.55);
  }

  backgroundContext.beginPath();
  points.forEach((point, index) => {
    if (index === 0) {
      backgroundContext.moveTo(point.x, point.y);
    } else {
      backgroundContext.lineTo(point.x, point.y);
    }
  });
  backgroundContext.closePath();
  strokeInk(backgroundContext, chartStyle.sepiaMuted, 0.9);

  backgroundContext.beginPath();
  backgroundContext.arc(0, 0, radius * 0.35, 0, Math.PI * 2);
  backgroundContext.arc(0, 0, radius * 0.15, 0, Math.PI * 2);
  strokeInk(backgroundContext, chartStyle.sepiaMuted, 0.7);

  const labelSize = radius < 55 ? 8 : 10;
  const labelOptions = {
    size: labelSize,
    weight: "bold",
    color: "rgba(83, 58, 34, 0.5)",
    align: "center",
    baseline: "middle",
  };
  drawSerifText(backgroundContext, "N", 0, -radius - labelSize * 0.85, labelOptions);
  drawSerifText(backgroundContext, "E", radius + labelSize * 0.85, 0, labelOptions);
  drawSerifText(backgroundContext, "S", 0, radius + labelSize * 0.85, labelOptions);
  drawSerifText(backgroundContext, "W", -radius - labelSize * 0.85, 0, labelOptions);

  backgroundContext.beginPath();
  backgroundContext.arc(0, 0, radius * 0.045, 0, Math.PI * 2);
  fillBrass(backgroundContext, chartStyle.brass);
  backgroundContext.restore();
}

function createParchmentBackground(width, height, pixelRatio) {
  const background = document.createElement("canvas");
  background.width = Math.round(width * pixelRatio);
  background.height = Math.round(height * pixelRatio);

  const backgroundContext = background.getContext("2d");
  if (!backgroundContext) {
    throw new Error("Unable to create the parchment background.");
  }
  backgroundContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

  const centerX = width / 2;
  const centerY = height / 2;
  const radius = Math.hypot(centerX, centerY);
  const paper = backgroundContext.createRadialGradient(
    centerX,
    centerY,
    Math.min(width, height) * 0.08,
    centerX,
    centerY,
    radius * 1.1
  );
  if (gameState.currentlevel === 2) {
    paper.addColorStop(0, "#dbe6e3");
    paper.addColorStop(0.68, "#c3d4d0");
    paper.addColorStop(1, "#8da39e");
  } else {
    paper.addColorStop(0, "#f3e8cb");
    paper.addColorStop(0.68, "#e8d7b2");
    paper.addColorStop(1, "#c2a073");
  }
  backgroundContext.fillStyle = paper;
  backgroundContext.fillRect(0, 0, width, height);

  const grain = backgroundContext.createPattern(createGrainTile(pixelRatio), "repeat");
  if (!grain) {
    throw new Error("Unable to apply the parchment grain texture.");
  }
  backgroundContext.globalAlpha = 0.45;
  backgroundContext.fillStyle = grain;
  backgroundContext.fillRect(0, 0, width, height);
  backgroundContext.globalAlpha = 1;

  const inset = Math.min(32, Math.max(12, Math.min(width, height) * 0.035));
  const right = width - inset;
  const bottom = height - inset;
  const innerWidth = right - inset;
  const innerHeight = bottom - inset;

  const longitudeCount = Math.max(4, Math.round(innerWidth / 110));
  const latitudeCount = Math.max(4, Math.round(innerHeight / 100));
  backgroundContext.lineCap = "round";

  for (let i = 1; i < longitudeCount; i += 1) {
    const x = inset + (innerWidth * i) / longitudeCount;
    const major = i % 4 === 0;
    backgroundContext.beginPath();
    backgroundContext.moveTo(x, inset);
    backgroundContext.lineTo(x, bottom);
    strokeInk(
      backgroundContext,
      major ? "rgba(99, 73, 43, 0.22)" : "rgba(99, 73, 43, 0.12)",
      major ? 1 : 0.65
    );
  }

  for (let i = 1; i < latitudeCount; i += 1) {
    const y = inset + (innerHeight * i) / latitudeCount;
    const major = i % 4 === 0;
    backgroundContext.beginPath();
    backgroundContext.moveTo(inset, y);
    backgroundContext.lineTo(right, y);
    strokeInk(
      backgroundContext,
      major ? "rgba(99, 73, 43, 0.22)" : "rgba(99, 73, 43, 0.12)",
      major ? 1 : 0.65
    );
  }

  drawRhumbLines(backgroundContext, centerX, centerY, inset, width, height);
  drawCompassRose(
    backgroundContext,
    centerX,
    centerY,
    Math.min(innerWidth, innerHeight) * 0.14
  );

  backgroundContext.beginPath();
  backgroundContext.rect(inset, inset, innerWidth, innerHeight);
  strokeInk(backgroundContext, "rgba(91, 62, 34, 0.42)", 1);

  for (let major = 0; major <= 1; major += 1) {
    backgroundContext.beginPath();
    const horizontalTicks = Math.max(2, Math.floor(innerWidth / 25));
    const verticalTicks = Math.max(2, Math.floor(innerHeight / 25));

    for (let i = 0; i <= horizontalTicks; i += 1) {
      if (Number(i % 5 === 0) !== Boolean(major)) {
        continue;
      }
      const x = inset + (innerWidth * i) / horizontalTicks;
      const length = major ? 9 : 4;
      backgroundContext.moveTo(x, inset);
      backgroundContext.lineTo(x, inset + length);
      backgroundContext.moveTo(x, bottom);
      backgroundContext.lineTo(x, bottom - length);
    }

    for (let i = 0; i <= verticalTicks; i += 1) {
      if (Number(i % 5 === 0) !== Boolean(major)) {
        continue;
      }
      const y = inset + (innerHeight * i) / verticalTicks;
      const length = major ? 9 : 4;
      backgroundContext.moveTo(inset, y);
      backgroundContext.lineTo(inset + length, y);
      backgroundContext.moveTo(right, y);
      backgroundContext.lineTo(right - length, y);
    }

    strokeInk(
      backgroundContext,
      major ? "rgba(91, 62, 34, 0.62)" : "rgba(91, 62, 34, 0.38)",
      major ? 1.2 : 0.7
    );
  }

  return background;
}

function resizeCanvas() {
  const bounds = canvas.getBoundingClientRect();
  const pixelRatio = window.devicePixelRatio || 1;
  const width = Math.round(bounds.width * pixelRatio);
  const height = Math.round(bounds.height * pixelRatio);

  const sizeChanged = canvas.width !== width || canvas.height !== height;
  if (sizeChanged) {
    canvas.width = width;
    canvas.height = height;
  }

  if (sizeChanged || canvasPixelRatio !== pixelRatio) {
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    canvasPixelRatio = pixelRatio;
  }

  canvasWidth = bounds.width;
  canvasHeight = bounds.height;
  backgroundCanvas = createParchmentBackground(canvasWidth, canvasHeight, pixelRatio);
}

function initializeCalmSoundingsLevel() {
  if (
    gameState.currentlevel !== 1
    || gameState.capstans.length > 0
    || gameState.barges.length > 0
  ) {
    return;
  }

  const capstanX = canvasWidth * 0.21;
  const capstanY = canvasHeight * 0.68;
  const bargeX = canvasWidth * 0.73;
  const bargeY = canvasHeight * 0.68;
  const bargeLength = Math.min(108, Math.max(72, canvasWidth * 0.32));
  const bargeBeam = Math.min(42, Math.max(30, canvasWidth * 0.13));
  const berthWidth = Math.min(150, Math.max(96, canvasWidth * 0.36));
  const berthHeight = Math.min(120, Math.max(72, canvasHeight * 0.12));
  const berthX = Math.max(8, capstanX - berthWidth / 2);
  const berthY = Math.min(canvasHeight - berthHeight - 8, canvasHeight * 0.82);
  const chainDistance = Math.hypot(bargeX - capstanX, bargeY - capstanY);
  const shoalVertices = [
    { x: canvasWidth * 0.64, y: canvasHeight * 0.27 },
    { x: canvasWidth * 0.84, y: canvasHeight * 0.25 },
    { x: canvasWidth * 0.94, y: canvasHeight * 0.33 },
    { x: canvasWidth * 0.88, y: canvasHeight * 0.39 },
    { x: canvasWidth * 0.67, y: canvasHeight * 0.38 },
    { x: canvasWidth * 0.60, y: canvasHeight * 0.32 },
  ];

  gameState.stormduration = 240;
  gameState.stormtimer = gameState.stormduration;
  gameState.ambienttemperaturecycle = 480;
  gameState.capstans = [{
    x: capstanX,
    y: capstanY,
    radius: 31,
    rotation: 0,
    toothCount: 16,
    haulingAzimuth: (
      (Math.atan2(bargeX - capstanX, capstanY - bargeY) * 180) / Math.PI + 360
    ) % 360,
    pawlEngaged: true,
    assignedBargeIndex: 0,
    chainLength: chainDistance + 36,
    chainTakeUpPerTooth: 5,
    maxHaulForce: 1400,
  }];
  gameState.barges = [{
    x: bargeX,
    y: bargeY,
    vx: 0,
    vy: 0,
    rotation: 0,
    length: bargeLength,
    beam: bargeBeam,
    collisionRadius: bargeBeam / 2,
    mass: 900,
    waterDrag: 0.24,
    alignmentRate: 2.8,
    hullIntegrity: 100,
    maxHullIntegrity: 100,
  }];
  gameState.shoals = [{ vertices: shoalVertices }];
  gameState.currentzones = [{
    x: canvasWidth * 0.5,
    y: canvasHeight * 0.66,
    radius: Math.hypot(canvasWidth * 0.3, canvasHeight * 0.17),
    vx: 2.8,
    vy: 0.55,
    oscillationFrequency: 0,
    phase: Math.PI / 2,
  }];
  gameState.moorings = [{
    x: berthX,
    y: berthY,
    width: berthWidth,
    height: berthHeight,
    maxDockingSpeed: 8,
    assignedBargeIndex: 0,
  }];
  gameState.activecapstanindex = 0;
  levelSnapshot = null;
}

function initializeCrossCurrentStraitLevel() {
  if (gameState.currentlevel !== 2) {
    return;
  }

  const capstanX = canvasWidth * 0.14;
  const capstanY = canvasHeight * 0.54;
  const bargeX = canvasWidth * 0.85;
  const bargeY = canvasHeight * 0.25;
  const bargeLength = Math.min(104, Math.max(68, canvasWidth * 0.28));
  const bargeBeam = Math.min(38, Math.max(28, canvasWidth * 0.11));
  const berthWidth = Math.min(150, Math.max(96, canvasWidth * 0.3));
  const berthHeight = Math.min(116, Math.max(70, canvasHeight * 0.14));
  const berthX = Math.max(8, canvasWidth * 0.04);
  const berthY = Math.min(canvasHeight - berthHeight - 8, canvasHeight * 0.77);
  const chainDistance = Math.hypot(bargeX - capstanX, bargeY - capstanY);
  const currentRadius = Math.hypot(canvasWidth * 0.24, canvasHeight * 0.15);
  const boomLength = Math.min(112, Math.max(66, canvasWidth * 0.15));
  const buoyRadius = Math.min(15, Math.max(10, Math.min(canvasWidth, canvasHeight) * 0.025));

  gameState.stormduration = 225;
  gameState.ambienttemperaturecycle = 100;
  gameState.capstans = [{
    x: capstanX,
    y: capstanY,
    radius: 31,
    rotation: 0,
    toothCount: 16,
    haulingAzimuth: (
      (Math.atan2(bargeX - capstanX, capstanY - bargeY) * 180) / Math.PI + 360
    ) % 360,
    pawlEngaged: true,
    passiveBackdriveRate: 3,
    backdriveAccumulator: 0,
    assignedBargeIndex: 0,
    chainLength: chainDistance + 18,
    chainTakeUpPerTooth: 5,
    chainStiffness: 28,
    maxHaulForce: 1450,
  }];
  gameState.barges = [{
    x: bargeX,
    y: bargeY,
    vx: 0,
    vy: 0,
    rotation: 0,
    length: bargeLength,
    beam: bargeBeam,
    collisionRadius: bargeBeam / 2,
    mass: 980,
    waterDrag: 0.22,
    alignmentRate: 2.8,
    hullIntegrity: 100,
    maxHullIntegrity: 100,
  }];
  gameState.shoals = [
    // Central Reef Island splitting North & South straits
    {
      vertices: [
        { x: canvasWidth * 0.42, y: canvasHeight * 0.42 },
        { x: canvasWidth * 0.57, y: canvasHeight * 0.41 },
        { x: canvasWidth * 0.60, y: canvasHeight * 0.54 },
        { x: canvasWidth * 0.55, y: canvasHeight * 0.64 },
        { x: canvasWidth * 0.41, y: canvasHeight * 0.62 },
        { x: canvasWidth * 0.38, y: canvasHeight * 0.51 },
      ],
    },
    // North-West Headland narrowing North Strait
    {
      vertices: [
        { x: canvasWidth * 0.06, y: canvasHeight * 0.14 },
        { x: canvasWidth * 0.30, y: canvasHeight * 0.15 },
        { x: canvasWidth * 0.33, y: canvasHeight * 0.25 },
        { x: canvasWidth * 0.24, y: canvasHeight * 0.31 },
        { x: canvasWidth * 0.08, y: canvasHeight * 0.29 },
      ],
    },
    // South-East Reef narrowing South Strait
    {
      vertices: [
        { x: canvasWidth * 0.67, y: canvasHeight * 0.76 },
        { x: canvasWidth * 0.90, y: canvasHeight * 0.75 },
        { x: canvasWidth * 0.94, y: canvasHeight * 0.92 },
        { x: canvasWidth * 0.65, y: canvasHeight * 0.92 },
      ],
    },
  ];
  gameState.currentzones = [
    {
      x: canvasWidth * 0.52,
      y: canvasHeight * 0.28,
      radius: currentRadius,
      vx: 1.5,
      vy: 6.5,
      oscillationFrequency: 0.025,
      phase: Math.PI / 2,
    },
    {
      x: canvasWidth * 0.46,
      y: canvasHeight * 0.74,
      radius: currentRadius,
      vx: -1.5,
      vy: -6.5,
      oscillationFrequency: 0.025,
      phase: Math.PI / 2,
    },
  ];
  gameState.movingObstacles = [
    {
      startX: canvasWidth * 0.68,
      startY: canvasHeight * 0.20,
      endX: canvasWidth * 0.68,
      endY: canvasHeight * 0.38,
      x: canvasWidth * 0.68,
      y: canvasHeight * 0.20,
      radius: buoyRadius,
      speed: 0.95,
      phase: 0,
      label: "DRIFT BUOY",
    },
    {
      startX: canvasWidth * 0.29,
      startY: canvasHeight * 0.47,
      endX: canvasWidth * 0.29,
      endY: canvasHeight * 0.71,
      x: canvasWidth * 0.29,
      y: canvasHeight * 0.71,
      radius: buoyRadius,
      speed: 0.85,
      phase: Math.PI,
      label: "DRIFT BUOY",
    },
  ];
  gameState.rotatingBarriers = [
    {
      x: canvasWidth * 0.49,
      y: canvasHeight * 0.28,
      length: boomLength,
      thickness: 10,
      angle: 0.4,
      angularVelocity: 0.55,
      label: "NORTH BOOM",
    },
    {
      x: canvasWidth * 0.49,
      y: canvasHeight * 0.74,
      length: boomLength,
      thickness: 10,
      angle: 1.8,
      angularVelocity: -0.48,
      label: "SOUTH BOOM",
    },
  ];
  gameState.dangerZones = [
    {
      x: canvasWidth * 0.76,
      y: canvasHeight * 0.56,
      radius: Math.min(44, Math.max(24, Math.min(canvasWidth, canvasHeight) * 0.075)),
      damagePerSecond: 14,
      swirlSpeed: 2.1,
      phase: 0,
      label: "REEF BOIL",
    },
    {
      x: canvasWidth * 0.33,
      y: canvasHeight * 0.84,
      radius: Math.min(38, Math.max(22, Math.min(canvasWidth, canvasHeight) * 0.065)),
      damagePerSecond: 14,
      swirlSpeed: -2.0,
      phase: 1.2,
      label: "REEF BOIL",
    },
  ];
  gameState.moorings = [{
    x: berthX,
    y: berthY,
    width: berthWidth,
    height: berthHeight,
    maxDockingSpeed: 8,
    assignedBargeIndex: 0,
  }];
  gameState.activecapstanindex = 0;
  levelSnapshot = null;
}

function initializeSplitReefChannelsLevel() {
  if (gameState.currentlevel !== 3) {
    return;
  }

  const capstanX = Math.max(39, canvasWidth * 0.12);
  const bargeX = canvasWidth * 0.86;
  const northLaneY = canvasHeight * 0.42;
  const southLaneY = canvasHeight * 0.68;
  const bargeLength = Math.min(92, Math.max(58, canvasWidth * 0.28));
  const bargeBeam = Math.min(34, Math.max(24, canvasWidth * 0.11));
  const berthWidth = Math.min(128, Math.max(84, canvasWidth * 0.22));
  const berthHeight = Math.min(58, Math.max(38, canvasHeight * 0.09));
  const berthX = Math.max(8, canvasWidth * 0.04);
  const currentRadius = Math.max(
    70,
    Math.min(canvasWidth * 0.26, canvasHeight * 0.24)
  );
  const laneDefinitions = [
    { y: northLaneY, assignedBargeIndex: 0 },
    { y: southLaneY, assignedBargeIndex: 1 },
  ];

  gameState.stormduration = 180;
  gameState.ambienttemperaturecycle = 90;
  gameState.capstans = laneDefinitions.map((lane) => ({
    x: capstanX,
    y: lane.y,
    radius: 31,
    rotation: 0,
    toothCount: 16,
    haulingAzimuth: 90,
    pawlEngaged: true,
    assignedBargeIndex: lane.assignedBargeIndex,
    chainLength: bargeX - capstanX + 2,
    chainTakeUpPerTooth: 5,
    chainStiffness: 24,
    maxHaulForce: 1200,
  }));
  gameState.barges = laneDefinitions.map((lane) => ({
    x: bargeX,
    y: lane.y,
    vx: 0,
    vy: 0,
    rotation: 0,
    length: bargeLength,
    beam: bargeBeam,
    collisionRadius: bargeBeam / 2,
    mass: 900,
    waterDrag: 0.24,
    alignmentRate: 2.8,
    hullIntegrity: 100,
    maxHullIntegrity: 100,
  }));
  gameState.shoals = [
    {
      vertices: [
        { x: canvasWidth * 0.04, y: canvasHeight * 0.25 },
        { x: canvasWidth * 0.29, y: canvasHeight * 0.245 },
        { x: canvasWidth * 0.57, y: canvasHeight * 0.27 },
        { x: canvasWidth * 0.83, y: canvasHeight * 0.245 },
        { x: canvasWidth * 0.96, y: canvasHeight * 0.285 },
        { x: canvasWidth * 0.82, y: canvasHeight * 0.29 },
        { x: canvasWidth * 0.53, y: canvasHeight * 0.28 },
        { x: canvasWidth * 0.24, y: canvasHeight * 0.29 },
        { x: canvasWidth * 0.03, y: canvasHeight * 0.285 },
      ],
    },
    {
      vertices: [
        { x: canvasWidth * 0.02, y: canvasHeight * 0.51 },
        { x: canvasWidth * 0.21, y: canvasHeight * 0.505 },
        { x: canvasWidth * 0.44, y: canvasHeight * 0.515 },
        { x: canvasWidth * 0.7, y: canvasHeight * 0.505 },
        { x: canvasWidth * 0.98, y: canvasHeight * 0.52 },
        { x: canvasWidth * 0.95, y: canvasHeight * 0.55 },
        { x: canvasWidth * 0.73, y: canvasHeight * 0.545 },
        { x: canvasWidth * 0.49, y: canvasHeight * 0.54 },
        { x: canvasWidth * 0.24, y: canvasHeight * 0.55 },
        { x: canvasWidth * 0.03, y: canvasHeight * 0.54 },
      ],
    },
    {
      vertices: [
        { x: canvasWidth * 0.04, y: canvasHeight * 0.8 },
        { x: canvasWidth * 0.23, y: canvasHeight * 0.78 },
        { x: canvasWidth * 0.48, y: canvasHeight * 0.81 },
        { x: canvasWidth * 0.74, y: canvasHeight * 0.78 },
        { x: canvasWidth * 0.96, y: canvasHeight * 0.82 },
        { x: canvasWidth * 0.92, y: canvasHeight * 0.88 },
        { x: canvasWidth * 0.64, y: canvasHeight * 0.9 },
        { x: canvasWidth * 0.32, y: canvasHeight * 0.87 },
        { x: canvasWidth * 0.06, y: canvasHeight * 0.9 },
      ],
    },
  ];
  gameState.currentzones = [
    {
      x: canvasWidth * 0.76,
      y: northLaneY,
      radius: currentRadius,
      vx: 1.5,
      vy: 10,
      oscillationFrequency: 0.045,
      phase: Math.PI / 2,
    },
    {
      x: canvasWidth * 0.76,
      y: southLaneY,
      radius: currentRadius,
      vx: -1.5,
      vy: -10,
      oscillationFrequency: 0.045,
      phase: Math.PI / 2,
    },
  ];
  gameState.moorings = laneDefinitions.map((lane) => ({
    x: berthX,
    y: lane.y - berthHeight / 2,
    width: berthWidth,
    height: berthHeight,
    maxDockingSpeed: 7,
    assignedBargeIndex: lane.assignedBargeIndex,
  }));
  gameState.activecapstanindex = 0;
  levelSnapshot = null;
}

function initializeTidalEddyRelayLevel() {
  if (gameState.currentlevel !== 4) {
    return;
  }

  const capstanX = Math.max(39, canvasWidth * 0.12);
  const bargeX = canvasWidth * 0.86;
  const northLaneY = canvasHeight * 0.39;
  const southLaneY = canvasHeight * 0.68;
  const bargeLength = Math.min(96, Math.max(60, canvasWidth * 0.29));
  const bargeBeam = Math.min(36, Math.max(26, canvasWidth * 0.12));
  const berthWidth = Math.min(128, Math.max(84, canvasWidth * 0.22));
  const berthHeight = Math.min(60, Math.max(40, canvasHeight * 0.09));
  const berthX = Math.max(8, canvasWidth * 0.04);
  const tidalRadius = Math.max(
    70,
    Math.min(canvasWidth * 0.28, canvasHeight * 0.18)
  );
  const eddyRadius = Math.max(
    70,
    Math.min(canvasWidth * 0.35, canvasHeight * 0.145)
  );
  const laneDefinitions = [
    { y: northLaneY, assignedBargeIndex: 0 },
    { y: southLaneY, assignedBargeIndex: 1 },
  ];

  gameState.stormduration = 195;
  gameState.ambienttemperaturecycle = 72;
  gameState.capstans = laneDefinitions.map((lane) => ({
    x: capstanX,
    y: lane.y,
    radius: 31,
    rotation: 0,
    toothCount: 16,
    haulingAzimuth: 90,
    pawlEngaged: true,
    assignedBargeIndex: lane.assignedBargeIndex,
    chainLength: bargeX - capstanX + 2,
    chainTakeUpPerTooth: 5,
    chainStiffness: 26,
    maxHaulForce: 2000,
  }));
  gameState.barges = laneDefinitions.map((lane) => ({
    x: bargeX,
    y: lane.y,
    vx: 0,
    vy: 0,
    rotation: 0,
    length: bargeLength,
    beam: bargeBeam,
    collisionRadius: bargeBeam / 2,
    mass: 950,
    waterDrag: 0.22,
    currentResponseRate: 0.35,
    alignmentRate: 2.8,
    hullIntegrity: 100,
    maxHullIntegrity: 100,
  }));
  gameState.shoals = [
    {
      vertices: [
        { x: canvasWidth * 0.34, y: canvasHeight * 0.49 },
        { x: canvasWidth * 0.42, y: canvasHeight * 0.465 },
        { x: canvasWidth * 0.56, y: canvasHeight * 0.48 },
        { x: canvasWidth * 0.67, y: canvasHeight * 0.505 },
        { x: canvasWidth * 0.64, y: canvasHeight * 0.55 },
        { x: canvasWidth * 0.51, y: canvasHeight * 0.565 },
        { x: canvasWidth * 0.38, y: canvasHeight * 0.54 },
      ],
    },
    {
      vertices: [
        { x: canvasWidth * 0.24, y: canvasHeight * 0.465 },
        { x: canvasWidth * 0.37, y: canvasHeight * 0.45 },
        { x: canvasWidth * 0.43, y: canvasHeight * 0.48 },
        { x: canvasWidth * 0.35, y: canvasHeight * 0.505 },
        { x: canvasWidth * 0.23, y: canvasHeight * 0.495 },
      ],
    },
    {
      vertices: [
        { x: canvasWidth * 0.61, y: canvasHeight * 0.52 },
        { x: canvasWidth * 0.73, y: canvasHeight * 0.505 },
        { x: canvasWidth * 0.8, y: canvasHeight * 0.53 },
        { x: canvasWidth * 0.72, y: canvasHeight * 0.565 },
        { x: canvasWidth * 0.62, y: canvasHeight * 0.56 },
      ],
    },
  ];
  gameState.currentzones = [
    {
      x: canvasWidth * 0.74,
      y: northLaneY,
      radius: tidalRadius,
      vx: 10,
      vy: 2,
      oscillationFrequency: 0.025,
      phase: Math.PI / 2,
    },
    {
      x: canvasWidth * 0.74,
      y: southLaneY,
      radius: tidalRadius,
      vx: 10,
      vy: -2,
      oscillationFrequency: 0.025,
      phase: Math.PI / 2,
    },
    {
      x: canvasWidth * 0.55,
      y: canvasHeight * 0.44,
      radius: eddyRadius,
      vx: 0,
      vy: 0,
      eddyStrength: 17,
      oscillationFrequency: 0.04,
      phase: 0,
    },
    {
      x: canvasWidth * 0.55,
      y: canvasHeight * 0.56,
      radius: eddyRadius,
      vx: 0,
      vy: 0,
      eddyStrength: -17,
      oscillationFrequency: 0.04,
      phase: 0,
    },
  ];
  gameState.moorings = laneDefinitions.map((lane) => ({
    x: berthX,
    y: lane.y - berthHeight / 2,
    width: berthWidth,
    height: berthHeight,
    maxDockingSpeed: 7,
    assignedBargeIndex: lane.assignedBargeIndex,
  }));
  gameState.activecapstanindex = 0;
  levelSnapshot = null;
}

function initializeMagneticMaelstromLevel() {
  if (gameState.currentlevel !== 5) {
    return;
  }

  const capstanX = Math.max(39, canvasWidth * 0.12);
  const bargeX = canvasWidth * 0.84;
  const northLaneY = canvasHeight * 0.39;
  const southLaneY = canvasHeight * 0.68;
  const bargeLength = Math.min(98, Math.max(62, canvasWidth * 0.3));
  const bargeBeam = Math.min(38, Math.max(28, canvasWidth * 0.13));
  const berthWidth = Math.min(128, Math.max(84, canvasWidth * 0.22));
  const berthHeight = Math.min(60, Math.max(40, canvasHeight * 0.09));
  const berthX = Math.max(8, canvasWidth * 0.04);
  const galeRadius = Math.max(
    80,
    Math.min(canvasWidth * 0.44, canvasHeight * 0.24)
  );
  const eddyRadius = Math.max(
    80,
    Math.min(canvasWidth * 0.35, canvasHeight * 0.17)
  );
  const laneDefinitions = [
    { y: northLaneY, assignedBargeIndex: 0 },
    { y: southLaneY, assignedBargeIndex: 1 },
  ];

  gameState.stormduration = 150;
  gameState.ambienttemperaturecycle = 36;
  gameState.capstans = laneDefinitions.map((lane) => ({
    x: capstanX,
    y: lane.y,
    radius: 31,
    rotation: 0,
    toothCount: 16,
    haulingAzimuth: 90,
    pawlEngaged: true,
    assignedBargeIndex: lane.assignedBargeIndex,
    chainLength: bargeX - capstanX + 3,
    chainTakeUpPerTooth: 5,
    chainStiffness: 28,
    maxHaulForce: 2200,
  }));
  gameState.barges = laneDefinitions.map((lane) => ({
    x: bargeX,
    y: lane.y,
    vx: 0,
    vy: 0,
    rotation: 0,
    length: bargeLength,
    beam: bargeBeam,
    collisionRadius: bargeBeam / 2,
    mass: 1000,
    waterDrag: 0.18,
    currentResponseRate: 0.25,
    alignmentRate: 3,
    hullIntegrity: 100,
    maxHullIntegrity: 100,
  }));
  gameState.shoals = [
    {
      vertices: [
        { x: canvasWidth * 0.34, y: canvasHeight * 0.49 },
        { x: canvasWidth * 0.42, y: canvasHeight * 0.47 },
        { x: canvasWidth * 0.58, y: canvasHeight * 0.48 },
        { x: canvasWidth * 0.68, y: canvasHeight * 0.515 },
        { x: canvasWidth * 0.63, y: canvasHeight * 0.56 },
        { x: canvasWidth * 0.48, y: canvasHeight * 0.575 },
        { x: canvasWidth * 0.36, y: canvasHeight * 0.54 },
      ],
    },
    {
      vertices: [
        { x: canvasWidth * 0.2, y: canvasHeight * 0.49 },
        { x: canvasWidth * 0.34, y: canvasHeight * 0.465 },
        { x: canvasWidth * 0.4, y: canvasHeight * 0.49 },
        { x: canvasWidth * 0.34, y: canvasHeight * 0.525 },
        { x: canvasWidth * 0.22, y: canvasHeight * 0.52 },
      ],
    },
    {
      vertices: [
        { x: canvasWidth * 0.62, y: canvasHeight * 0.52 },
        { x: canvasWidth * 0.76, y: canvasHeight * 0.49 },
        { x: canvasWidth * 0.82, y: canvasHeight * 0.535 },
        { x: canvasWidth * 0.72, y: canvasHeight * 0.57 },
        { x: canvasWidth * 0.62, y: canvasHeight * 0.56 },
      ],
    },
  ];
  gameState.currentzones = [
    {
      x: canvasWidth * 0.74,
      y: northLaneY,
      radius: galeRadius,
      vx: 20,
      vy: 18,
      oscillationFrequency: 0.055,
      phase: Math.PI / 2,
    },
    {
      x: canvasWidth * 0.74,
      y: southLaneY,
      radius: galeRadius,
      vx: -20,
      vy: -18,
      oscillationFrequency: 0.047,
      phase: Math.PI / 2 + 0.7,
    },
    {
      x: canvasWidth * 0.55,
      y: canvasHeight * 0.44,
      radius: eddyRadius,
      vx: 0,
      vy: 0,
      eddyStrength: 24,
      oscillationFrequency: 0.075,
      phase: 0,
    },
    {
      x: canvasWidth * 0.55,
      y: canvasHeight * 0.56,
      radius: eddyRadius,
      vx: 0,
      vy: 0,
      eddyStrength: -24,
      oscillationFrequency: 0.065,
      phase: 0,
    },
  ];
  gameState.moorings = laneDefinitions.map((lane) => ({
    x: berthX,
    y: lane.y - berthHeight / 2,
    width: berthWidth,
    height: berthHeight,
    maxDockingSpeed: 6,
    assignedBargeIndex: lane.assignedBargeIndex,
  }));
  gameState.activecapstanindex = 0;
  levelSnapshot = null;
}

function getMagneticPulseEnvelope() {
  const pulseAge = stormJitterTime % magneticPulsePeriodSeconds;
  const halfDuration = magneticPulseDurationSeconds / 2;
  const strength = Math.max(0, 1 - Math.abs(pulseAge - halfDuration) / halfDuration);
  return strength * strength * (3 - 2 * strength);
}

function getStormMagneticDriftDegrees() {
  const remaining = Math.max(0, gameState.stormtimer);
  const urgency = Math.max(0, Math.min(1, (stormWarningSeconds - remaining) / stormWarningSeconds));
  const oscillation = (
    Math.sin(stormJitterTime * 31)
    + 0.45 * Math.sin(stormJitterTime * 47)
  ) / 1.45;
  const stormDrift = oscillation * urgency * 0.85;
  if (gameState.currentlevel !== 5) {
    return stormDrift;
  }

  const pulse = (
    Math.sin(stormJitterTime * 29)
    + 0.5 * Math.sin(stormJitterTime * 47)
  ) / 1.5;
  return stormDrift + getMagneticPulseEnvelope() * pulse * 7.5;
}

function releasePointerCrank() {
  if (!pointerCrank) {
    return;
  }
  const activePointerId = pointerCrank.pointerId;
  pointerCrank = null;
  canvas.style.cursor = "";
  if (canvas.hasPointerCapture(activePointerId)) {
    canvas.releasePointerCapture(activePointerId);
  }
}

function computeLevelScoreBreakdown() {
  const basePoints = 1000 * gameState.currentlevel;
  const timeBonus = Math.round(gameState.stormtimer * 5);
  const bargeCount = gameState.barges.length;
  const totalHullRatio = bargeCount > 0
    ? gameState.barges.reduce((sum, barge) => {
        const hull = getBargeHullState(barge);
        return sum + hull.integrity / hull.maxIntegrity;
      }, 0) / bargeCount
    : 1;
  const hullBonus = Math.round(totalHullRatio * 500);
  const levelTotal = basePoints + timeBonus + hullBonus;
  return {
    basePoints,
    timeBonus,
    hullBonus,
    levelTotal,
  };
}

function setGameOutcome(outcome) {
  gameState.gamestate = outcome;
  releasePointerCrank();
  stopTouchHold();
  if (outcome === "chart-cleared") {
    const breakdown = computeLevelScoreBreakdown();
    gameState.levelScoreBreakdown = breakdown;
    gameState.score += breakdown.levelTotal;
    if (!gameState.completedLevels.includes(gameState.currentlevel)) {
      gameState.completedLevels.push(gameState.currentlevel);
    }
    const nextUnlocked = Math.min(maximumCampaignLevel, gameState.currentlevel + 1);
    if (nextUnlocked > gameState.highestUnlockedLevel) {
      gameState.highestUnlockedLevel = nextUnlocked;
    }
    saveProgress(gameState.highestUnlockedLevel, gameState.completedLevels);
    if (gameState.score > gameState.bestScore) {
      gameState.bestScore = gameState.score;
      saveBestScore(gameState.bestScore);
    }
    updateScoreHud();
    playOutcomeChime(true);
  } else if (outcome === "campaign-cleared") {
    if (!gameState.completedLevels.includes(gameState.currentlevel)) {
      gameState.completedLevels.push(gameState.currentlevel);
      saveProgress(gameState.highestUnlockedLevel, gameState.completedLevels);
    }
    if (gameState.score > gameState.bestScore) {
      gameState.bestScore = gameState.score;
      saveBestScore(gameState.bestScore);
    }
    updateScoreHud();
    playOutcomeChime(true);
  } else if (outcome === "route-blocked" || outcome === "hull-breached") {
    gameState.levelScoreBreakdown = null;
    playOutcomeChime(false);
  }
  syncOverlayUI();
}

function captureLevelSnapshot() {
  if (levelSnapshot && levelSnapshot.currentlevel === gameState.currentlevel) {
    return;
  }
  if (
    gameState.capstans.length === 0
    && gameState.barges.length === 0
    && gameState.currentzones.length === 0
  ) {
    return;
  }
  levelSnapshot = {
    currentlevel: gameState.currentlevel,
    capstans: gameState.capstans.map((capstan) => ({ ...capstan })),
    barges: gameState.barges.map((barge) => ({ ...barge })),
    currentzones: gameState.currentzones.map((zone) => ({ ...zone })),
  };
}

function restoreLevelSnapshot() {
  captureLevelSnapshot();
  if (!levelSnapshot || levelSnapshot.currentlevel !== gameState.currentlevel) {
    return;
  }
  gameState.capstans = levelSnapshot.capstans.map((capstan) => ({ ...capstan }));
  gameState.barges = levelSnapshot.barges.map((barge) => ({ ...barge }));
  gameState.currentzones = levelSnapshot.currentzones.map((zone) => ({ ...zone }));
  gameState.activecapstanindex = gameState.capstans.length > 0 ? 0 : -1;
}

function loadLevel(levelNumber) {
  const clampedLevel = Math.max(1, Math.min(maximumCampaignLevel, levelNumber));
  gameState.currentlevel = clampedLevel;
  gameState.capstans = [];
  gameState.barges = [];
  gameState.shoals = [];
  gameState.currentzones = [];
  gameState.movingObstacles = [];
  gameState.rotatingBarriers = [];
  gameState.dangerZones = [];
  gameState.moorings = [];
  gameState.levelScoreBreakdown = null;
  levelSnapshot = null;

  if (clampedLevel === 1) {
    initializeCalmSoundingsLevel();
  } else if (clampedLevel === 2) {
    initializeCrossCurrentStraitLevel();
  } else if (clampedLevel === 3) {
    initializeSplitReefChannelsLevel();
  } else if (clampedLevel === 4) {
    initializeTidalEddyRelayLevel();
  } else {
    initializeMagneticMaelstromLevel();
  }

  if (canvasWidth > 0 && canvasHeight > 0) {
    backgroundCanvas = createParchmentBackground(
      canvasWidth,
      canvasHeight,
      canvasPixelRatio || window.devicePixelRatio || 1
    );
  }
}

function beginCurrentLevel() {
  gameState.gamestate = gameState.currentlevel === 2 ? "level-intro" : "playing";
  gameState.stormtimer = gameState.stormduration;
  gameState.ambienttemp = ambientTemperatureMean;
  gameState.ambienttemperaturephase = 0;
  gameState.activecapstanindex = gameState.capstans.length > 0 ? 0 : -1;
  gameState.levelScoreBreakdown = null;
  stormJitterTime = 0;
  currentStreamlineTime = 0;
  accumulator = 0;
  gameState.particles.length = 0;
  pendingCrankInputs.length = 0;
  crankInputCooldown = 0;
  if (gameState.gamestate === "level-intro") {
    playLevelIntroChime();
  }
  syncOverlayUI();
}

function beginLevelPlayFromIntro() {
  if (gameState.gamestate !== "level-intro") {
    return;
  }
  unlockSoundAudio();
  gameState.gamestate = "playing";
  syncOverlayUI();
}

function startGame(levelNumber = 1) {
  unlockSoundAudio();
  gameState.score = 0;
  loadLevel(levelNumber);
  beginCurrentLevel();
  captureLevelSnapshot();
  updateScoreHud();
}

function restartLevel() {
  unlockSoundAudio();
  releasePointerCrank();
  stopTouchHold();
  loadLevel(gameState.currentlevel);
  beginCurrentLevel();
  captureLevelSnapshot();
  updateScoreHud();
}

function pauseGame() {
  if (gameState.gamestate !== "playing") {
    return;
  }
  gameState.gamestate = "paused";
  releasePointerCrank();
  stopTouchHold();
  syncOverlayUI();
}

function resumeGame() {
  if (gameState.gamestate !== "paused") {
    return;
  }
  unlockSoundAudio();
  gameState.gamestate = "playing";
  syncOverlayUI();
}

function togglePause() {
  if (gameState.gamestate === "playing") {
    pauseGame();
  } else if (gameState.gamestate === "paused") {
    resumeGame();
  }
}

function goToMainMenu() {
  releasePointerCrank();
  stopTouchHold();
  loadLevel(1);
  gameState.gamestate = "start";
  syncOverlayUI();
}

function advanceLevel() {
  if (gameState.gamestate !== "chart-cleared") {
    return;
  }
  unlockSoundAudio();
  if (gameState.currentlevel >= maximumCampaignLevel) {
    setGameOutcome("campaign-cleared");
    return;
  }
  loadLevel(gameState.currentlevel + 1);
  beginCurrentLevel();
  captureLevelSnapshot();
}

function triggerStormLoss() {
  gameState.stormtimer = 0;
  setGameOutcome("route-blocked");
}

function getStormPanelWidth() {
  const desiredWidth = canvasWidth < 280 ? canvasWidth * 0.42 : 112;
  return Math.min(112, Math.max(84, desiredWidth));
}

function drawStormTimer(targetContext) {
  if (!Number.isFinite(gameState.stormtimer) || gameState.stormtimer < 0) {
    throw new TypeError("stormtimer must be a non-negative finite number.");
  }
  const totalSeconds = Math.ceil(gameState.stormtimer);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const timerText = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  const panelWidth = getStormPanelWidth();
  const panelHeight = 38;
  const x = Math.max(12, canvasWidth - panelWidth - 16);
  const y = 16;
  const warning = gameState.stormtimer <= stormWarningSeconds;
  const ink = warning ? "#9a4034" : chartStyle.sepiaInk;

  targetContext.save();
  targetContext.fillStyle = "rgba(242, 231, 207, 0.84)";
  targetContext.fillRect(x, y, panelWidth, panelHeight);
  targetContext.strokeStyle = warning ? "rgba(154, 64, 52, 0.72)" : chartStyle.sepiaMuted;
  targetContext.lineWidth = 1;
  targetContext.strokeRect(x, y, panelWidth, panelHeight);
  drawMonospaceText(targetContext, "STORM", x + 8, y + 11, {
    size: panelWidth < 96 ? 6.5 : 8,
    weight: "bold",
    color: ink,
    baseline: "middle",
  });
  drawMonospaceText(targetContext, timerText, x + panelWidth - 8, y + 26, {
    size: panelWidth < 96 ? 12 : 15,
    weight: "bold",
    color: ink,
    align: "right",
    baseline: "middle",
  });
  targetContext.restore();
}

function drawLevelSelector(targetContext) {
  if (
    !Number.isInteger(gameState.currentlevel)
    || gameState.currentlevel < 1
    || gameState.currentlevel > maximumCampaignLevel
  ) {
    throw new RangeError("currentlevel must identify one of the available charts.");
  }

  const stormWidth = getStormPanelWidth();
  const stormX = Math.max(12, canvasWidth - stormWidth - 16);
  const x = 12;
  const gap = 3;
  const availableWidth = stormX - x - 12;
  const tabWidth = Math.min(24, (availableWidth - gap * 4) / maximumCampaignLevel);
  if (tabWidth < 10) {
    return;
  }

  const y = 24;
  const height = 22;
  targetContext.save();
  for (let index = 0; index < maximumCampaignLevel; index += 1) {
    const tabX = x + index * (tabWidth + gap);
    const level = index + 1;
    const current = level === gameState.currentlevel;
    const completed = level < gameState.currentlevel;
    targetContext.fillStyle = current
      ? "rgba(167, 122, 59, 0.24)"
      : completed
        ? "rgba(74, 105, 73, 0.13)"
        : "rgba(239, 226, 198, 0.62)";
    targetContext.fillRect(tabX, y, tabWidth, height);
    targetContext.strokeStyle = current
      ? chartStyle.brass
      : completed
        ? "rgba(74, 105, 73, 0.62)"
        : chartStyle.sepiaMuted;
    targetContext.lineWidth = current ? 1.3 : 0.75;
    targetContext.strokeRect(tabX, y, tabWidth, height);
    drawMonospaceText(targetContext, level, tabX + tabWidth / 2, y + height / 2, {
      size: 7.5,
      weight: current ? "bold" : "normal",
      color: current
        ? chartStyle.sepiaInk
        : completed
          ? "#4a6949"
          : "rgba(91, 62, 34, 0.54)",
      align: "center",
      baseline: "middle",
      maxWidth: Math.max(0, tabWidth - 2),
    });
  }
  targetContext.restore();
}

function drawBottomTelemetry(targetContext) {
  if (!Number.isFinite(gameState.ambienttemp)) {
    throw new TypeError("ambienttemp must be a finite number.");
  }

  const panelX = 12;
  const panelY = Math.max(8, canvasHeight - 40);
  const panelWidth = Math.max(0, canvasWidth - 24);
  const panelHeight = 32;
  const innerX = panelX + 8;
  const innerWidth = Math.max(0, panelWidth - 16);
  const gap = 6;
  const groupWidth = Math.max(0, (innerWidth - gap * 2) * 0.4);
  const pawlWidth = Math.max(0, innerWidth - groupWidth * 2 - gap * 2);
  const temperatureX = innerX;
  const tensionX = temperatureX + groupWidth + gap;
  const pawlX = tensionX + groupWidth + gap;
  const labelY = panelY + 8;
  const meterY = panelY + 19;
  const meterHeight = 6;
  const temperatureProgress = Math.max(
    0,
    Math.min(
      1,
      (gameState.ambienttemp - (ambientTemperatureMean - ambientTemperatureAmplitude))
        / (ambientTemperatureAmplitude * 2)
    )
  );
  const expanding = gameState.ambienttemp > ambientTemperatureMean;
  const thermalLabel = expanding ? "EXPANSION" : "CONTRACTION";
  const thermalColor = expanding ? "#aa673e" : "#547981";

  const activeCapstan = getActiveCapstan();
  const capstanIndex = activeCapstan ? gameState.activecapstanindex : 0;
  const capstan = activeCapstan ?? gameState.capstans[0] ?? null;
  let tension = 0;
  let tensionRatio = 0;
  let pawlEngaged = false;
  let slipping = false;
  if (capstan) {
    tension = capstan.chainTension ?? 0;
    const threshold = getPawlSlipThreshold(capstan);
    const slipTimer = capstan.pawlSlipTimer ?? 0;
    pawlEngaged = ensurePawlEngaged(capstan);
    if (!Number.isFinite(tension) || tension < 0 || !Number.isFinite(slipTimer) || slipTimer < 0) {
      throw new TypeError("Telemetry requires non-negative finite chain tension and slip timer values.");
    }
    tensionRatio = Math.max(0, Math.min(1, tension / threshold));
    slipping = slipTimer > 0;
  }

  targetContext.save();
  targetContext.fillStyle = "rgba(239, 226, 198, 0.78)";
  targetContext.fillRect(panelX, panelY, panelWidth, panelHeight);
  targetContext.strokeStyle = chartStyle.sepiaMuted;
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(panelX, panelY, panelWidth, panelHeight);

  targetContext.font = 'bold 5.8px "Courier New", monospace';
  targetContext.textBaseline = "middle";
  targetContext.fillStyle = thermalColor;
  targetContext.textAlign = "left";
  targetContext.fillText(thermalLabel, temperatureX, labelY, Math.max(0, groupWidth - 22));
  targetContext.textAlign = "right";
  targetContext.fillStyle = chartStyle.sepiaInk;
  targetContext.fillText(
    `${gameState.ambienttemp.toFixed(1)}C`,
    temperatureX + groupWidth,
    labelY,
    Math.min(22, groupWidth * 0.4)
  );

  const thermalGradient = targetContext.createLinearGradient(
    temperatureX,
    meterY,
    temperatureX + groupWidth,
    meterY
  );
  thermalGradient.addColorStop(0, "#547981");
  thermalGradient.addColorStop(0.5, "#d0bd94");
  thermalGradient.addColorStop(1, "#aa673e");
  targetContext.fillStyle = thermalGradient;
  targetContext.fillRect(temperatureX, meterY, groupWidth, meterHeight);
  targetContext.strokeStyle = "rgba(70, 47, 28, 0.78)";
  targetContext.strokeRect(temperatureX, meterY, groupWidth, meterHeight);
  const temperatureMarkerX = temperatureX + temperatureProgress * groupWidth;
  targetContext.beginPath();
  targetContext.moveTo(temperatureMarkerX, meterY - 2);
  targetContext.lineTo(temperatureMarkerX, meterY + meterHeight + 2);
  targetContext.strokeStyle = chartStyle.sepiaInk;
  targetContext.lineWidth = 1.3;
  targetContext.stroke();

  targetContext.font = 'bold 5.8px "Courier New", monospace';
  targetContext.textAlign = "left";
  targetContext.fillStyle = chartStyle.sepiaInk;
  targetContext.fillText("TENSION", tensionX, labelY, Math.max(0, groupWidth - 22));
  targetContext.textAlign = "right";
  targetContext.fillText(
    `${Math.round(tensionRatio * 100)}%`,
    tensionX + groupWidth,
    labelY,
    Math.min(22, groupWidth * 0.4)
  );
  targetContext.fillStyle = "rgba(54, 41, 28, 0.34)";
  targetContext.fillRect(tensionX, meterY, groupWidth, meterHeight);
  targetContext.fillStyle = "rgba(176, 59, 43, 0.58)";
  targetContext.fillRect(tensionX + groupWidth * 0.8, meterY, groupWidth * 0.2, meterHeight);
  targetContext.fillStyle = slipping || tensionRatio >= 0.8 ? "#bd4634" : chartStyle.brass;
  targetContext.fillRect(tensionX, meterY, groupWidth * tensionRatio, meterHeight);
  targetContext.strokeStyle = "rgba(70, 47, 28, 0.78)";
  targetContext.strokeRect(tensionX, meterY, groupWidth, meterHeight);

  targetContext.fillStyle = slipping
    ? "rgba(189, 70, 52, 0.16)"
    : pawlEngaged
      ? "rgba(74, 105, 73, 0.14)"
      : "rgba(167, 122, 59, 0.13)";
  targetContext.fillRect(pawlX, panelY + 4, pawlWidth, 24);
  targetContext.strokeStyle = slipping
    ? "#bd4634"
    : pawlEngaged
      ? "rgba(74, 105, 73, 0.7)"
      : "rgba(167, 122, 59, 0.7)";
  targetContext.strokeRect(pawlX, panelY + 4, pawlWidth, 24);
  targetContext.font = 'bold 5.8px "Courier New", monospace';
  targetContext.fillStyle = chartStyle.sepiaInk;
  targetContext.textAlign = "center";
  targetContext.fillText(
    capstan ? `RIG ${capstanIndex + 1}` : "NO RIG",
    pawlX + pawlWidth / 2,
    panelY + 10,
    Math.max(0, pawlWidth - 2)
  );
  targetContext.fillStyle = slipping ? "#a53b2d" : pawlEngaged ? "#4a6949" : "#9b6b32";
  targetContext.fillText(
    slipping ? "SLIP" : pawlEngaged ? "LOCKED" : "OPEN",
    pawlX + pawlWidth / 2,
    panelY + 21,
    Math.max(0, pawlWidth - 2)
  );
  targetContext.restore();
}

function drawStarterCallout(targetContext, anchorX, anchorY, lines, preferredX, preferredY, requestedWidth) {
  const width = Math.min(requestedWidth, Math.max(0, canvasWidth - 16));
  const height = lines.length * 11 + 10;
  const x = Math.max(8, Math.min(canvasWidth - width - 8, preferredX));
  const y = Math.max(8, Math.min(canvasHeight - height - 8, preferredY));
  const leaderX = Math.max(x, Math.min(x + width, anchorX));
  const leaderY = Math.max(y, Math.min(y + height, anchorY));

  drawProjectionLine(targetContext, anchorX, anchorY, leaderX, leaderY, {
    color: "rgba(78, 56, 37, 0.48)",
    width: 0.75,
    dash: [2, 3],
  });
  targetContext.save();
  targetContext.fillStyle = "rgba(239, 226, 198, 0.9)";
  targetContext.fillRect(x, y, width, height);
  targetContext.strokeStyle = "rgba(91, 62, 34, 0.58)";
  targetContext.lineWidth = 0.75;
  targetContext.strokeRect(x, y, width, height);
  lines.forEach((line, index) => {
    drawMonospaceText(targetContext, line, x + 5, y + 9 + index * 11, {
      size: index === 0 ? 7.5 : 7,
      weight: index === 0 ? "bold" : "normal",
      color: index === 0 ? chartStyle.sepiaInk : "#315c66",
      baseline: "middle",
      maxWidth: Math.max(0, width - 10),
    });
  });
  targetContext.restore();
}

function drawStarterTutorial(targetContext) {
  if (
    gameState.currentlevel !== 1
    || gameState.gamestate !== "playing"
    || gameState.capstans.length === 0
    || gameState.currentzones.length === 0
    || gameState.moorings.length === 0
  ) {
    return;
  }

  const timerWidth = Math.min(112, Math.max(84, canvasWidth - 24));
  const timerX = Math.max(12, canvasWidth - timerWidth - 16);
  const narrowChart = canvasWidth <= 640;
  const panelX = 16;
  const panelY = narrowChart ? 104 : 16;
  const panelWidth = narrowChart
    ? Math.max(0, Math.min(220, canvasWidth - 32))
    : Math.max(0, Math.min(168, timerX - 24));
  if (panelWidth >= 64) {
    targetContext.save();
    targetContext.fillStyle = "rgba(239, 226, 198, 0.88)";
    targetContext.fillRect(panelX, panelY, panelWidth, 66);
    targetContext.strokeStyle = chartStyle.sepiaMuted;
    targetContext.lineWidth = 0.8;
    targetContext.strokeRect(panelX, panelY, panelWidth, 66);
    [
      "CHART 01 / CALM SOUNDINGS",
      "W/S AIM   D CRANK",
      "SPACE PAWL / DRAG WIND",
      "CRAB UPSTREAM; DOCK SLOW",
    ].forEach((line, index) => {
      drawMonospaceText(targetContext, line, panelX + 6, panelY + 11 + index * 14, {
        size: index === 0 ? 7 : 7.2,
        weight: index === 0 ? "bold" : "normal",
        color: index === 0 ? chartStyle.sepiaInk : "#315c66",
        baseline: "middle",
        maxWidth: Math.max(0, panelWidth - 12),
      });
    });
    targetContext.restore();
  }

  const current = gameState.currentzones[0];
  drawStarterCallout(
    targetContext,
    current.x,
    current.y,
    ["GENTLE CURRENT", "CRAB UPSTREAM"],
    current.x - 62,
    current.y - current.radius - 24,
    126
  );

  const shoal = gameState.shoals[0];
  if (shoal) {
    const geometry = getShoalGeometry(shoal);
    drawMonospaceText(
      targetContext,
      "WIDE SHOAL",
      geometry.centroidX,
      geometry.centroidY - 4,
      {
        size: 6,
        weight: "bold",
        color: chartStyle.sepiaInk,
        align: "center",
        baseline: "middle",
        maxWidth: canvasWidth * 0.3,
      }
    );
    drawMonospaceText(
      targetContext,
      "PASS WELL CLEAR",
      geometry.centroidX,
      geometry.centroidY + 7,
      {
        size: 6,
        color: chartStyle.sepiaInk,
        align: "center",
        baseline: "middle",
        maxWidth: canvasWidth * 0.3,
      }
    );
  }

  const berth = gameState.moorings[0];
  const berthBounds = getMooringBounds(berth);
  drawStarterCallout(
    targetContext,
    berthBounds.x + berthBounds.width / 2,
    berthBounds.y + berthBounds.height / 2,
    ["SAFE BERTH", `DOCK BELOW ${berthBounds.maxDockingSpeed}`],
    berthBounds.x + berthBounds.width + 8,
    berthBounds.y + berthBounds.height / 2 - 16,
    132
  );
}

function drawCrossCurrentTutorial(targetContext) {
  if (
    gameState.currentlevel !== 2
    || gameState.gamestate !== "playing"
    || gameState.capstans.length === 0
    || gameState.currentzones.length < 2
    || gameState.moorings.length === 0
  ) {
    return;
  }

  const timerWidth = Math.min(112, Math.max(84, canvasWidth - 24));
  const timerX = Math.max(12, canvasWidth - timerWidth - 16);
  const narrowChart = canvasWidth <= 640;
  const panelX = 16;
  const panelY = narrowChart ? 104 : 16;
  const panelWidth = narrowChart
    ? Math.max(0, Math.min(220, canvasWidth - 32))
    : Math.max(0, Math.min(168, timerX - 24));
  if (panelWidth < 64) {
    return;
  }

  targetContext.save();
  targetContext.fillStyle = "rgba(219, 230, 227, 0.92)";
  targetContext.fillRect(panelX, panelY, panelWidth, 66);
  targetContext.strokeStyle = chartStyle.sepiaMuted;
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(panelX, panelY, panelWidth, 66);
  [
    "CHART 02 / DEEP STRAIT",
    "NORTH OR SOUTH CHANNEL",
    "TIME BUOYS & BOOMS",
    "AVOID REEF BOIL ZONES",
  ].forEach((line, index) => {
    drawMonospaceText(targetContext, line, panelX + 6, panelY + 11 + index * 14, {
      size: index === 0 ? 7 : 7.2,
      weight: index === 0 ? "bold" : "normal",
      color: index === 0 ? chartStyle.sepiaInk : "#315c66",
      baseline: "middle",
      maxWidth: Math.max(0, panelWidth - 12),
    });
  });
  targetContext.restore();
}

function drawSplitReefTutorial(targetContext) {
  if (
    gameState.currentlevel !== 3
    || gameState.gamestate !== "playing"
    || gameState.capstans.length < 2
    || gameState.currentzones.length < 2
    || gameState.moorings.length < 2
  ) {
    return;
  }

  const timerWidth = Math.min(112, Math.max(84, canvasWidth - 24));
  const timerX = Math.max(12, canvasWidth - timerWidth - 16);
  const narrowChart = canvasWidth <= 640;
  const panelX = 16;
  const panelY = narrowChart ? 104 : 16;
  const panelWidth = narrowChart
    ? Math.max(0, Math.min(220, canvasWidth - 32))
    : Math.max(0, Math.min(168, timerX - 24));
  if (panelWidth < 64) {
    return;
  }

  targetContext.save();
  targetContext.fillStyle = "rgba(239, 226, 198, 0.9)";
  targetContext.fillRect(panelX, panelY, panelWidth, 66);
  targetContext.strokeStyle = chartStyle.sepiaMuted;
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(panelX, panelY, panelWidth, 66);
  [
    "CHART 03 / SPLIT REEFS",
    "1/2 OR TAB: SELECT RIG",
    "W/S AIM; D WIND; SPACE PAWL",
    "OPPOSING SETS / CRAB UPSTREAM",
  ].forEach((line, index) => {
    drawMonospaceText(targetContext, line, panelX + 6, panelY + 10 + index * 14, {
      size: index === 0 ? 7 : 7.2,
      weight: index === 0 ? "bold" : "normal",
      color: index === 0 ? chartStyle.sepiaInk : "#315c66",
      baseline: "middle",
      maxWidth: Math.max(0, panelWidth - 12),
    });
  });
  targetContext.restore();

  const northSet = getCurrentZoneState(gameState.currentzones[0]).vy;
  const southSet = getCurrentZoneState(gameState.currentzones[1]).vy;
  const describeSet = (velocity) => (
    velocity > 0.15 ? "SOUTH" : velocity < -0.15 ? "NORTH" : "EASING"
  );
  const labelOptions = {
    size: 6.5,
    weight: "bold",
    color: "#315c66",
    align: "center",
    baseline: "middle",
    maxWidth: canvasWidth * 0.56,
  };
  drawMonospaceText(
    targetContext,
    `NORTH SET: ${describeSet(northSet)}`,
    canvasWidth * 0.75,
    gameState.barges[0].y + (gameState.barges[0].beam ?? 24) / 2 + 9,
    labelOptions
  );
  drawMonospaceText(
    targetContext,
    `SOUTH SET: ${describeSet(southSet)}`,
    canvasWidth * 0.75,
    gameState.barges[1].y - (gameState.barges[1].beam ?? 24) / 2 - 9,
    labelOptions
  );
}

function drawTidalEddyTutorial(targetContext) {
  if (
    gameState.currentlevel !== 4
    || gameState.gamestate !== "playing"
    || gameState.capstans.length < 2
    || gameState.currentzones.length < 4
    || gameState.moorings.length < 2
  ) {
    return;
  }

  const timerWidth = Math.min(112, Math.max(84, canvasWidth - 24));
  const timerX = Math.max(12, canvasWidth - timerWidth - 16);
  const narrowChart = canvasWidth <= 640;
  const panelX = 16;
  const panelY = narrowChart ? 104 : 16;
  const panelWidth = narrowChart
    ? Math.max(0, Math.min(220, canvasWidth - 32))
    : Math.max(0, Math.min(168, timerX - 24));
  if (panelWidth < 64) {
    return;
  }

  const tideVelocity = getCurrentZoneState(gameState.currentzones[0]).vx;
  const tideDirection = tideVelocity > 0.15
    ? "EAST"
    : tideVelocity < -0.15
      ? "WEST"
      : "EASING";
  const expansionAdvice = gameState.ambienttemp > ambientTemperatureMean
    ? "EXPANSION / SPRINT BOTH RIGS"
    : "CONTRACTION / PAWL ON";

  targetContext.save();
  targetContext.fillStyle = "rgba(239, 226, 198, 0.9)";
  targetContext.fillRect(panelX, panelY, panelWidth, 80);
  targetContext.strokeStyle = chartStyle.sepiaMuted;
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(panelX, panelY, panelWidth, 80);
  [
    "CHART 04 / TIDAL EDDY",
    "1/2 OR TAB: SELECT RIG",
    "W/S CRAB CENTRAL SHOALS",
    "D WIND / SPACE PAWL",
    expansionAdvice,
    `TIDE REVERSAL / ${tideDirection}`,
  ].forEach((line, index) => {
    drawMonospaceText(targetContext, line, panelX + 6, panelY + 9 + index * 12, {
      size: index === 0 ? 7 : 6.7,
      weight: index === 0 || index === 4 ? "bold" : "normal",
      color: index === 0
        ? chartStyle.sepiaInk
        : index === 4
          ? gameState.ambienttemp > ambientTemperatureMean ? "#315c66" : "#963f2d"
          : "#315c66",
      baseline: "middle",
      maxWidth: Math.max(0, panelWidth - 12),
    });
  });
  targetContext.restore();

  drawMonospaceText(targetContext, "EDDY / CW", gameState.currentzones[2].x, gameState.currentzones[2].y, {
    size: 6.5,
    weight: "bold",
    color: "#315c66",
    align: "center",
    baseline: "middle",
    maxWidth: canvasWidth * 0.32,
  });
  drawMonospaceText(targetContext, "EDDY / CCW", gameState.currentzones[3].x, gameState.currentzones[3].y, {
    size: 6.5,
    weight: "bold",
    color: "#315c66",
    align: "center",
    baseline: "middle",
    maxWidth: canvasWidth * 0.32,
  });
}

function drawMagneticMaelstromTutorial(targetContext) {
  if (
    gameState.currentlevel !== 5
    || gameState.gamestate !== "playing"
    || gameState.capstans.length < 2
    || gameState.currentzones.length < 2
    || gameState.moorings.length < 2
  ) {
    return;
  }

  const timerWidth = Math.min(112, Math.max(84, canvasWidth - 24));
  const timerX = Math.max(12, canvasWidth - timerWidth - 16);
  const narrowChart = canvasWidth <= 640;
  const panelX = 16;
  const panelY = narrowChart ? 104 : 16;
  const panelWidth = narrowChart
    ? Math.max(0, Math.min(220, canvasWidth - 32))
    : Math.max(0, Math.min(168, timerX - 24));
  if (panelWidth < 64) {
    return;
  }

  const pulseActive = getMagneticPulseEnvelope() > 0.05;
  const pulseAge = stormJitterTime % magneticPulsePeriodSeconds;
  const pulseAdvice = pulseActive
    ? "DECLINATION PULSE / ACTIVE"
    : `NEXT MAG PULSE / ${Math.ceil(magneticPulsePeriodSeconds - pulseAge)}S`;
  const tideVelocity = getCurrentZoneState(gameState.currentzones[0]).vx;
  const tideDirection = tideVelocity > 0.15
    ? "EAST"
    : tideVelocity < -0.15
      ? "WEST"
      : "EASING";
  const expansion = gameState.ambienttemp > ambientTemperatureMean;

  targetContext.save();
  targetContext.fillStyle = "rgba(239, 226, 198, 0.9)";
  targetContext.fillRect(panelX, panelY, panelWidth, 80);
  targetContext.strokeStyle = chartStyle.sepiaMuted;
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(panelX, panelY, panelWidth, 80);
  [
    "CHART 05 / MAGNETIC MAELSTROM",
    "1/2 OR TAB: SELECT RIG",
    "W/S CRAB CENTRAL SHOALS",
    "D WIND / SPACE PAWL",
    expansion ? "EXPANSION / SPRINT BOTH RIGS" : "CONTRACTION / PAWL ON",
    pulseAdvice,
    `TIDE REVERSAL / ${tideDirection}`,
  ].forEach((line, index) => {
    drawMonospaceText(targetContext, line, panelX + 6, panelY + 8 + index * 10, {
      size: index === 0 ? 6.7 : 6.3,
      weight: index === 0 || index === 4 || (index === 5 && pulseActive) ? "bold" : "normal",
      color: index === 0
        ? chartStyle.sepiaInk
        : index === 4
          ? expansion ? "#315c66" : "#963f2d"
          : index === 5 && pulseActive
            ? "#963f2d"
            : "#315c66",
      baseline: "middle",
      maxWidth: Math.max(0, panelWidth - 12),
    });
  });
  targetContext.restore();
}

function drawGameOutcomeOverlay(targetContext) {
  const outcomes = {
    "chart-cleared": {
      title: "CHART CLEARED",
      message: "ALL BARGES SAFELY MORED",
      detail: "",
      action: gameState.currentlevel < maximumCampaignLevel
        ? "N  NEXT LEVEL     R  RESTART"
        : "N  COMPLETE VOYAGE   R  RESTART",
      accent: "#55704d",
    },
    "hull-breached": {
      title: "HULL BREACHED",
      message: "A BARGE HAS FOUNDERED",
      detail: "",
      action: "R  RESTART THIS LEVEL",
      accent: "#8f3f2d",
    },
    "route-blocked": {
      title: "STORM FRONT ARRIVED",
      message: "THE ROUTE IS BLOCKED",
      detail: "TIME  00:00",
      action: "R  RESTART THIS LEVEL",
      accent: "#8f3f2d",
    },
    "campaign-cleared": {
      title: "ALL CHARTS CLEARED",
      message: "THE VOYAGE IS COMPLETE",
      detail: "",
      action: "R  REPLAY LEVEL 05",
      accent: "#55704d",
    },
  };
  const outcome = outcomes[gameState.gamestate];
  if (!outcome) {
    return;
  }

  targetContext.save();
  targetContext.fillStyle = "rgba(43, 34, 27, 0.64)";
  targetContext.fillRect(0, 0, canvasWidth, canvasHeight);

  const panelWidth = Math.max(0, Math.min(380, canvasWidth - 32));
  const panelHeight = 176;
  const x = (canvasWidth - panelWidth) / 2;
  const y = (canvasHeight - panelHeight) / 2;
  targetContext.fillStyle = "rgba(239, 226, 198, 0.97)";
  targetContext.fillRect(x, y, panelWidth, panelHeight);
  targetContext.strokeStyle = outcome.accent;
  targetContext.lineWidth = 2.2;
  targetContext.strokeRect(x, y, panelWidth, panelHeight);
  targetContext.strokeStyle = "rgba(91, 62, 34, 0.42)";
  targetContext.lineWidth = 0.8;
  targetContext.strokeRect(x + 6, y + 6, Math.max(0, panelWidth - 12), panelHeight - 12);
  drawMonospaceText(
    targetContext,
    `CHART ${String(gameState.currentlevel).padStart(2, "0")}`,
    canvasWidth / 2,
    y + 22,
    {
      size: 8,
      weight: "bold",
      color: chartStyle.sepiaMuted,
      align: "center",
      baseline: "middle",
    }
  );
  drawSerifText(targetContext, outcome.title, canvasWidth / 2, y + 54, {
    size: 23,
    weight: "bold",
    color: outcome.accent,
    align: "center",
    baseline: "middle",
    maxWidth: Math.max(0, panelWidth - 24),
  });
  drawMonospaceText(targetContext, outcome.message, canvasWidth / 2, y + 94, {
    size: 10,
    weight: "bold",
    color: chartStyle.sepiaInk,
    align: "center",
    baseline: "middle",
  });
  if (outcome.detail) {
    drawMonospaceText(targetContext, outcome.detail, canvasWidth / 2, y + 116, {
      size: 10,
      weight: "bold",
      color: outcome.accent,
      align: "center",
      baseline: "middle",
    });
  }
  drawMonospaceText(targetContext, outcome.action, canvasWidth / 2, y + 149, {
    size: 10,
    weight: "bold",
    color: outcome.accent,
    align: "center",
    baseline: "middle",
    maxWidth: Math.max(0, panelWidth - 20),
  });
  targetContext.restore();
}

function update(deltaSeconds) {
  if (!Number.isFinite(deltaSeconds) || deltaSeconds < 0) {
    throw new TypeError("Game timestep must be a non-negative finite number.");
  }
  updateParticleEffects(deltaSeconds);
  if (gameState.gamestate !== "playing") {
    return;
  }
  if (!Number.isFinite(gameState.stormtimer)) {
    throw new TypeError("stormtimer must be a finite number.");
  }
  if (!Number.isFinite(gameState.ambienttemperaturecycle) || gameState.ambienttemperaturecycle <= 0) {
    throw new TypeError("ambienttemperaturecycle must be a positive finite number.");
  }

  captureLevelSnapshot();
  gameState.stormtimer = Math.max(0, gameState.stormtimer - deltaSeconds);
  if (gameState.stormtimer === 0) {
    triggerStormLoss();
    return;
  }
  stormJitterTime += deltaSeconds;
  currentStreamlineTime = (currentStreamlineTime + deltaSeconds) % 3600;
  gameState.ambienttemperaturephase = (
    gameState.ambienttemperaturephase
    + (Math.PI * 2 * deltaSeconds) / gameState.ambienttemperaturecycle
  ) % (Math.PI * 2);
  gameState.ambienttemp = ambientTemperatureMean
    + ambientTemperatureAmplitude * Math.sin(gameState.ambienttemperaturephase);

  if (dangerPulseCooldown > 0) {
    dangerPulseCooldown = Math.max(0, dangerPulseCooldown - deltaSeconds);
  }
  if (hazardImpactCooldown > 0) {
    hazardImpactCooldown = Math.max(0, hazardImpactCooldown - deltaSeconds);
  }

  processCrankInputBuffer(deltaSeconds);
  updateCurrentZones(deltaSeconds);
  updateMovingObstacles(deltaSeconds);
  updateRotatingBarriers(deltaSeconds);
  updateDangerZones(deltaSeconds);
  for (const capstan of gameState.capstans) {
    updateCapstanHaul(capstan, deltaSeconds);
  }
  for (let index = 0; index < gameState.barges.length; index += 1) {
    const barge = gameState.barges[index];
    updateBarge(barge, deltaSeconds);
    emitBargeWakeParticles(barge, deltaSeconds);
    resolveBargeShoalCollisions(barge);
    resolveBargeMovingObstacleCollisions(barge);
    resolveBargeRotatingBarrierCollisions(barge);
    applyDangerZoneEffects(barge, deltaSeconds);
    tryDockBarge(barge, index);
  }

  if (gameState.barges.some((barge) => getBargeHullState(barge).integrity <= 0)) {
    setGameOutcome("hull-breached");
    return;
  }
  if (
    gameState.barges.length > 0
    && gameState.barges.every((barge) => isBargeDocked(barge))
  ) {
    setGameOutcome("chart-cleared");
  }
}

function render() {
  context.clearRect(0, 0, canvasWidth, canvasHeight);
  if (backgroundCanvas) {
    context.drawImage(backgroundCanvas, 0, 0, canvasWidth, canvasHeight);
  }

  drawShoals(context);
  drawDangerZones(context);
  drawMoorings(context);
  drawCurrentZones(context);
  drawCurrentStreamlines(context);
  drawRotatingBarriers(context);
  drawMovingObstacles(context);

  for (const capstan of gameState.capstans) {
    drawCapstanChain(context, capstan);
  }

  const activeCapstan = getActiveCapstan();
  for (let index = 0; index < gameState.capstans.length; index += 1) {
    drawCapstan(
      context,
      gameState.capstans[index],
      index === gameState.activecapstanindex
    );
  }

  for (const barge of gameState.barges) {
    drawBarge(context, barge);
  }

  drawParticleEffects(context);

  if (activeCapstan) {
    drawBearingIndicator(context, activeCapstan);
  }

  drawStormTimer(context);
  drawLevelSelector(context);
  drawBottomTelemetry(context);
  if (gameState.gamestate === "playing") {
    drawStarterTutorial(context);
    drawCrossCurrentTutorial(context);
    drawSplitReefTutorial(context);
    drawTidalEddyTutorial(context);
    drawMagneticMaelstromTutorial(context);
  }
}

function frame(timestamp) {
  if (previousTime === 0) {
    previousTime = timestamp;
  }

  const elapsedSeconds = Math.min((timestamp - previousTime) / 1000, maxFrameSeconds);
  previousTime = timestamp;
  accumulator += elapsedSeconds;

  while (accumulator >= stepSeconds) {
    update(stepSeconds);
    accumulator -= stepSeconds;
  }

  render();
  window.requestAnimationFrame(frame);
}

const uiElements = {
  hudBar: document.getElementById("hud-bar"),
  hudLevelValue: document.getElementById("hud-level-value"),
  hudScoreValue: document.getElementById("hud-score-value"),
  btnSound: document.getElementById("btn-sound"),
  btnPause: document.getElementById("btn-pause"),
  btnRestart: document.getElementById("btn-restart"),
  touchControls: document.getElementById("touch-controls"),
  btnAimCcw: document.getElementById("btn-aim-ccw"),
  btnAimCw: document.getElementById("btn-aim-cw"),
  btnRig: document.getElementById("btn-rig"),
  btnPawl: document.getElementById("btn-pawl"),
  btnCrank: document.getElementById("btn-crank"),
  screenOverlay: document.getElementById("screen-overlay"),
  overlayKicker: document.getElementById("overlay-kicker"),
  overlayTitle: document.getElementById("overlay-title"),
  startCompassBadge: document.getElementById("start-compass-badge"),
  overlaySubtitle: document.getElementById("overlay-subtitle"),
  startInstructions: document.getElementById("start-instructions"),
  scoreBreakdown: document.getElementById("score-breakdown"),
  levelPicker: document.getElementById("level-picker"),
  levelPickerButtons: document.getElementById("level-picker-buttons"),
  btnPlay: document.getElementById("btn-play"),
  btnBeginLevel: document.getElementById("btn-begin-level"),
  btnResume: document.getElementById("btn-resume"),
  btnNextLevel: document.getElementById("btn-next-level"),
  btnOverlayRestart: document.getElementById("btn-overlay-restart"),
  btnMainMenu: document.getElementById("btn-main-menu"),
  btnReplayIntro: document.getElementById("replayBtn"),
};

let touchHoldIntervalId = null;
let selectedStartLevel = 1;

function stopTouchHold() {
  if (touchHoldIntervalId !== null) {
    window.clearInterval(touchHoldIntervalId);
    touchHoldIntervalId = null;
  }
  uiElements.btnAimCcw?.classList.remove("active");
  uiElements.btnAimCw?.classList.remove("active");
  uiElements.btnCrank?.classList.remove("active");
}

function updateScoreHud() {
  if (uiElements.hudScoreValue) {
    uiElements.hudScoreValue.textContent = String(gameState.score).padStart(4, "0");
  }
  if (uiElements.hudLevelValue) {
    uiElements.hudLevelValue.textContent = String(gameState.currentlevel).padStart(2, "0");
  }
}

function toggleSoundMute() {
  gameState.soundMuted = !gameState.soundMuted;
  if (!gameState.soundMuted) {
    unlockSoundAudio();
  }
  if (uiElements.btnSound) {
    uiElements.btnSound.textContent = gameState.soundMuted ? "SFX OFF" : "SFX ON";
    uiElements.btnSound.classList.toggle("muted", gameState.soundMuted);
  }
}

function ensureActiveCapstanForControl() {
  if (gameState.activecapstanindex === -1 && gameState.capstans.length > 0) {
    selectCapstan(0);
  }
  return getActiveCapstan();
}

function aimActiveCapstan(deltaDegrees) {
  if (gameState.gamestate !== "playing") {
    return;
  }
  unlockSoundAudio();
  const capstan = ensureActiveCapstanForControl();
  if (!capstan) {
    return;
  }
  const currentAzimuth = capstan.haulingAzimuth ?? 0;
  capstan.haulingAzimuth = ((currentAzimuth + deltaDegrees) % 360 + 360) % 360;
}

function crankActiveCapstanOnce() {
  if (gameState.gamestate !== "playing") {
    return;
  }
  unlockSoundAudio();
  const capstan = ensureActiveCapstanForControl();
  if (!capstan) {
    return;
  }
  ensurePawlEngaged(capstan);
  queueCrankInput(gameState.activecapstanindex);
}

function toggleActivePawl() {
  if (gameState.gamestate !== "playing") {
    return;
  }
  unlockSoundAudio();
  const capstan = ensureActiveCapstanForControl();
  if (!capstan) {
    return;
  }
  ensurePawlEngaged(capstan);
  capstan.pawlEngaged = !capstan.pawlEngaged;
  playPawlClank(capstan.pawlEngaged);
  if (pointerCrank && pointerCrank.capstanIndex === gameState.activecapstanindex) {
    pointerCrank.accumulatedAngle = 0;
  }
}

function renderLevelPicker() {
  const container = uiElements.levelPickerButtons;
  if (!container) {
    return;
  }
  if (selectedStartLevel > gameState.highestUnlockedLevel) {
    selectedStartLevel = gameState.highestUnlockedLevel;
  }
  container.innerHTML = "";
  for (let level = 1; level <= maximumCampaignLevel; level += 1) {
    const unlocked = level <= gameState.highestUnlockedLevel;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.disabled = !unlocked;
    btn.className = `level-chip${level === selectedStartLevel ? " selected" : ""}${unlocked ? "" : " locked"}`;
    btn.textContent = unlocked ? String(level) : `${level}🔒`;
    btn.setAttribute(
      "aria-label",
      unlocked ? `Select Chart ${level}` : `Chart ${level} locked`
    );
    if (unlocked) {
      btn.addEventListener("click", () => {
        selectedStartLevel = level;
        loadLevel(level);
        renderLevelPicker();
      });
    }
    container.appendChild(btn);
  }
}

function formatScoreBreakdownHtml(breakdown, totalScore, bestScore) {
  const rows = [];
  if (breakdown) {
    rows.push(`<div class="score-row"><span>Chart Clear Bonus</span><span>+${breakdown.basePoints}</span></div>`);
    rows.push(`<div class="score-row"><span>Time Remaining Bonus</span><span>+${breakdown.timeBonus}</span></div>`);
    rows.push(`<div class="score-row"><span>Hull Integrity Bonus</span><span>+${breakdown.hullBonus}</span></div>`);
  }
  rows.push(`<div class="score-row total"><span>Total Score</span><span>${totalScore}</span></div>`);
  rows.push(`<div class="score-row"><span>Best Score</span><span>${bestScore}</span></div>`);
  return rows.join("");
}

function syncOverlayUI() {
  const state = gameState.gamestate;
  const isPlaying = state === "playing";
  updateScoreHud();

  if (uiElements.hudBar) {
    uiElements.hudBar.classList.toggle("hidden", state === "start");
  }
  if (uiElements.touchControls) {
    uiElements.touchControls.classList.toggle("hidden", !isPlaying);
  }
  if (uiElements.btnRig) {
    uiElements.btnRig.classList.toggle("hidden", gameState.capstans.length <= 1);
  }
  if (uiElements.btnPause) {
    uiElements.btnPause.textContent = state === "paused" ? "RESUME" : "PAUSE";
  }
  if (!uiElements.screenOverlay) {
    return;
  }

  uiElements.screenOverlay.classList.toggle("hidden", isPlaying);
  if (isPlaying) {
    return;
  }

  uiElements.overlayTitle?.classList.remove("victory", "defeat");
  uiElements.startCompassBadge?.classList.add("hidden");
  uiElements.startInstructions?.classList.add("hidden");
  uiElements.scoreBreakdown?.classList.add("hidden");
  uiElements.levelPicker?.classList.add("hidden");
  uiElements.btnPlay?.classList.add("hidden");
  uiElements.btnBeginLevel?.classList.add("hidden");
  uiElements.btnResume?.classList.add("hidden");
  uiElements.btnNextLevel?.classList.add("hidden");
  uiElements.btnOverlayRestart?.classList.add("hidden");
  uiElements.btnMainMenu?.classList.add("hidden");
  uiElements.btnReplayIntro?.classList.add("hidden");

  if (state === "start") {
    uiElements.overlayKicker.textContent = "NAUTICAL NAVIGATION PUZZLE";
    uiElements.overlayTitle.textContent = "COMPASS CAPSTAN";
    uiElements.overlaySubtitle.textContent = "Rotate the compass bearing and crank the capstan to guide your barge safely past shoals and currents into the berth.";
    uiElements.startCompassBadge?.classList.remove("hidden");
    uiElements.startInstructions?.classList.remove("hidden");
    uiElements.levelPicker?.classList.remove("hidden");
    uiElements.btnPlay?.classList.remove("hidden");
    uiElements.btnReplayIntro?.classList.remove("hidden");
    renderLevelPicker();
    return;
  }

  if (state === "level-intro") {
    uiElements.overlayKicker.textContent = `CHART ${String(gameState.currentlevel).padStart(2, "0")} — ADVANCED NAVIGATION`;
    uiElements.overlayTitle.textContent = "DEEP STRAIT PASSAGE";
    uiElements.overlaySubtitle.textContent = "Choose the North or South strait around the central reef. Time your cranks past moving buoys, rotating harbor booms, and boiling reef danger zones.";
    if (uiElements.scoreBreakdown) {
      uiElements.scoreBreakdown.innerHTML = [
        `<div class="score-row"><span>Paths</span><span>North &amp; South Narrow Straits</span></div>`,
        `<div class="score-row"><span>Moving Hazards</span><span>Patrolling Drift Buoys</span></div>`,
        `<div class="score-row"><span>Timed Gates</span><span>Rotating Harbor Booms</span></div>`,
        `<div class="score-row"><span>Danger Zones</span><span>Reef Boil (Continuous Damage)</span></div>`,
      ].join("");
      uiElements.scoreBreakdown.classList.remove("hidden");
    }
    uiElements.btnBeginLevel?.classList.remove("hidden");
    uiElements.btnMainMenu?.classList.remove("hidden");
    return;
  }

  if (state === "paused") {
    uiElements.overlayKicker.textContent = `CHART ${String(gameState.currentlevel).padStart(2, "0")}`;
    uiElements.overlayTitle.textContent = "VOYAGE PAUSED";
    uiElements.overlaySubtitle.textContent = "Hold fast on the capstan. Resume when ready to continue your course.";
    uiElements.scoreBreakdown.innerHTML = formatScoreBreakdownHtml(null, gameState.score, gameState.bestScore);
    uiElements.scoreBreakdown?.classList.remove("hidden");
    uiElements.btnResume?.classList.remove("hidden");
    uiElements.btnOverlayRestart?.classList.remove("hidden");
    uiElements.btnMainMenu?.classList.remove("hidden");
    return;
  }

  if (state === "chart-cleared") {
    uiElements.overlayKicker.textContent = `CHART ${String(gameState.currentlevel).padStart(2, "0")}`;
    uiElements.overlayTitle.textContent = "CHART CLEARED";
    uiElements.overlayTitle.classList.add("victory");
    uiElements.overlaySubtitle.textContent = "All barges safely moored inside the harbor berth.";
    uiElements.scoreBreakdown.innerHTML = formatScoreBreakdownHtml(
      gameState.levelScoreBreakdown,
      gameState.score,
      gameState.bestScore
    );
    uiElements.scoreBreakdown?.classList.remove("hidden");
    if (uiElements.btnNextLevel) {
      uiElements.btnNextLevel.textContent = gameState.currentlevel < maximumCampaignLevel
        ? "NEXT LEVEL"
        : "COMPLETE VOYAGE";
      uiElements.btnNextLevel.classList.remove("hidden");
    }
    uiElements.btnOverlayRestart?.classList.remove("hidden");
    uiElements.btnMainMenu?.classList.remove("hidden");
    return;
  }

  if (state === "campaign-cleared") {
    uiElements.overlayKicker.textContent = "VOYAGE COMPLETE";
    uiElements.overlayTitle.textContent = "ALL CHARTS CLEARED";
    uiElements.overlayTitle.classList.add("victory");
    uiElements.overlaySubtitle.textContent = "You mastered every current, shoal, and magnetic storm across all 5 charts.";
    uiElements.scoreBreakdown.innerHTML = formatScoreBreakdownHtml(null, gameState.score, gameState.bestScore);
    uiElements.scoreBreakdown?.classList.remove("hidden");
    uiElements.btnOverlayRestart?.classList.remove("hidden");
    uiElements.btnMainMenu?.classList.remove("hidden");
    return;
  }

  // Defeat outcomes: hull-breached or route-blocked
  uiElements.overlayKicker.textContent = `CHART ${String(gameState.currentlevel).padStart(2, "0")}`;
  uiElements.overlayTitle.textContent = state === "hull-breached" ? "HULL BREACHED" : "STORM FRONT ARRIVED";
  uiElements.overlayTitle.classList.add("defeat");
  uiElements.overlaySubtitle.textContent = state === "hull-breached"
    ? "A barge struck a shoal too hard and foundered."
    : "Time expired before the barge reached the safe berth.";
  uiElements.scoreBreakdown.innerHTML = formatScoreBreakdownHtml(null, gameState.score, gameState.bestScore);
  uiElements.scoreBreakdown?.classList.remove("hidden");
  uiElements.btnOverlayRestart?.classList.remove("hidden");
  uiElements.btnMainMenu?.classList.remove("hidden");
}

function bindHoldButton(button, action, intervalMs) {
  if (!button) {
    return;
  }
  const startHold = (event) => {
    event.preventDefault();
    stopTouchHold();
    button.classList.add("active");
    action();
    touchHoldIntervalId = window.setInterval(action, intervalMs);
  };
  button.addEventListener("pointerdown", startHold);
  button.addEventListener("pointerup", stopTouchHold);
  button.addEventListener("pointercancel", stopTouchHold);
  button.addEventListener("pointerleave", stopTouchHold);
}

function setupUIControls() {
  uiElements.btnSound?.addEventListener("click", toggleSoundMute);
  uiElements.btnPause?.addEventListener("click", togglePause);
  uiElements.btnRestart?.addEventListener("click", restartLevel);

  uiElements.btnPlay?.addEventListener("click", () => startGame(selectedStartLevel));
  uiElements.btnBeginLevel?.addEventListener("click", beginLevelPlayFromIntro);
  uiElements.btnResume?.addEventListener("click", resumeGame);
  uiElements.btnNextLevel?.addEventListener("click", advanceLevel);
  uiElements.btnOverlayRestart?.addEventListener("click", restartLevel);
  uiElements.btnMainMenu?.addEventListener("click", goToMainMenu);

  bindHoldButton(uiElements.btnAimCcw, () => aimActiveCapstan(-azimuthStepDegrees * 2), 45);
  bindHoldButton(uiElements.btnAimCw, () => aimActiveCapstan(azimuthStepDegrees * 2), 45);
  bindHoldButton(uiElements.btnCrank, crankActiveCapstanOnce, 55);

  uiElements.btnPawl?.addEventListener("click", toggleActivePawl);
  uiElements.btnRig?.addEventListener("click", () => {
    if (gameState.gamestate === "playing" && gameState.capstans.length > 1) {
      cycleCapstanSelection(1);
    }
  });
}

window.addEventListener("resize", () => {
  resizeCanvas();
  if (gameState.gamestate === "start") {
    loadLevel(selectedStartLevel);
  }
});
window.addEventListener("keydown", handleKeyDown);
window.addEventListener("blur", stopTouchHold);
canvas.addEventListener("pointerdown", handlePointerDown);
canvas.addEventListener("pointermove", handlePointerMove);
canvas.addEventListener("pointerup", endPointerCrank);
canvas.addEventListener("pointercancel", endPointerCrank);
canvas.addEventListener("lostpointercapture", endPointerCrank);
resizeCanvas();
loadLevel(1);
setupUIControls();
updateScoreHud();
syncOverlayUI();
window.requestAnimationFrame(frame);