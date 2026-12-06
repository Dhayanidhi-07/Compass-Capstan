(function initCinematicIntro() {
  const introStage = document.getElementById("intro-stage");
  const topControls = document.getElementById("topControls");
  const openerText = document.getElementById("openerText");
  const spotlight = document.getElementById("spotlight");
  const brandBlock = document.getElementById("brandBlock");
  const brandTitle = document.getElementById("brandTitle");
  const brandTagline = document.getElementById("brandTagline");
  const emblemWrapper = document.getElementById("emblemWrapper");
  const gameTitleBlock = document.getElementById("gameTitleBlock");
  const skipBtn = document.getElementById("skipBtn");
  const replayBtn = document.getElementById("replayBtn");
  const soundToggle = document.getElementById("soundToggle");
  const soundIcon = document.getElementById("soundIcon");
  const soundLabel = document.getElementById("soundLabel");

  if (!introStage) {
    return;
  }

  let timers = [];
  let audioEnabled = false;
  let audioCtx = null;

  function playCinematicBoom() {
    if (!audioEnabled) {
      return;
    }
    try {
      if (!audioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
          return;
        }
        audioCtx = new AudioCtx();
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume();
      }

      const now = audioCtx.currentTime;
      const osc1 = audioCtx.createOscillator();
      const osc2 = audioCtx.createOscillator();
      const gain = audioCtx.createGain();

      osc1.type = "sine";
      osc1.frequency.setValueAtTime(68, now);
      osc1.frequency.exponentialRampToValueAtTime(34, now + 1.4);

      osc2.type = "triangle";
      osc2.frequency.setValueAtTime(136, now);
      osc2.frequency.exponentialRampToValueAtTime(55, now + 1.1);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.45, now + 0.06);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.8);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(audioCtx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 1.85);
      osc2.stop(now + 1.85);
    } catch {
      // Ignore Web Audio errors when blocked by autoplay policy.
    }
  }

  soundToggle?.addEventListener("click", () => {
    audioEnabled = !audioEnabled;
    if (soundIcon) {
      soundIcon.textContent = audioEnabled ? "🔊" : "🔇";
    }
    if (soundLabel) {
      soundLabel.textContent = audioEnabled ? "SOUND ON" : "SOUND OFF";
    }
    if (audioEnabled) {
      playCinematicBoom();
    }
  });

  function clearAllTimers() {
    timers.forEach((timerId) => window.clearTimeout(timerId));
    timers = [];
  }

  function finishIntro() {
    clearAllTimers();
    introStage.classList.add("intro-hidden");
    topControls?.classList.remove("visible");
  }

  function runIntroSequence() {
    clearAllTimers();

    introStage.classList.remove("intro-hidden");
    topControls?.classList.remove("visible");
    openerText?.classList.remove("show", "hide");
    spotlight?.classList.remove("active");
    brandBlock?.classList.remove("lifted");
    brandTitle?.classList.remove("snap-in");
    brandTagline?.classList.remove("reveal");
    emblemWrapper?.classList.remove("reveal");
    gameTitleBlock?.classList.remove("reveal");

    timers.push(window.setTimeout(() => {
      topControls?.classList.add("visible");
    }, 200));

    timers.push(window.setTimeout(() => {
      openerText?.classList.add("show");
    }, 600));

    timers.push(window.setTimeout(() => {
      openerText?.classList.remove("show");
      openerText?.classList.add("hide");
    }, 2100));

    timers.push(window.setTimeout(() => {
      spotlight?.classList.add("active");
      brandTitle?.classList.add("snap-in");
      brandTagline?.classList.add("reveal");
      playCinematicBoom();
    }, 2700));

    timers.push(window.setTimeout(() => {
      brandBlock?.classList.add("lifted");
      emblemWrapper?.classList.add("reveal");
      gameTitleBlock?.classList.add("reveal");
    }, 4400));

    timers.push(window.setTimeout(() => {
      finishIntro();
    }, 7600));
  }

  skipBtn?.addEventListener("click", finishIntro);
  replayBtn?.addEventListener("click", runIntroSequence);

  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", runIntroSequence);
  } else {
    runIntroSequence();
  }
})();
