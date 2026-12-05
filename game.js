const canvas = document.getElementById("game-canvas");
const context = canvas.getContext("2d");
const stepSeconds = 1 / 60;
const maxFrameSeconds = 0.25;

if (!context) {
  throw new Error("Unable to create a 2D canvas context.");
}

let canvasWidth = 0;
let canvasHeight = 0;
let canvasPixelRatio = 0;
let previousTime = 0;
let accumulator = 0;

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
}

function update(deltaSeconds) {
  // Add fixed-step game logic here.
}

function render() {
  context.clearRect(0, 0, canvasWidth, canvasHeight);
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

window.addEventListener("resize", resizeCanvas);
resizeCanvas();
window.requestAnimationFrame(frame);