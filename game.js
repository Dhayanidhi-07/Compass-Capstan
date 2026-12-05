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
let backgroundCanvas = null;
let previousTime = 0;
let accumulator = 0;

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
  paper.addColorStop(0, "#f3e8cb");
  paper.addColorStop(0.68, "#e8d7b2");
  paper.addColorStop(1, "#c2a073");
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
    backgroundContext.strokeStyle = major
      ? "rgba(99, 73, 43, 0.22)"
      : "rgba(99, 73, 43, 0.12)";
    backgroundContext.lineWidth = major ? 1 : 0.65;
    backgroundContext.stroke();
  }

  for (let i = 1; i < latitudeCount; i += 1) {
    const y = inset + (innerHeight * i) / latitudeCount;
    const major = i % 4 === 0;
    backgroundContext.beginPath();
    backgroundContext.moveTo(inset, y);
    backgroundContext.lineTo(right, y);
    backgroundContext.strokeStyle = major
      ? "rgba(99, 73, 43, 0.22)"
      : "rgba(99, 73, 43, 0.12)";
    backgroundContext.lineWidth = major ? 1 : 0.65;
    backgroundContext.stroke();
  }

  backgroundContext.strokeStyle = "rgba(91, 62, 34, 0.42)";
  backgroundContext.lineWidth = 1;
  backgroundContext.strokeRect(inset, inset, innerWidth, innerHeight);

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

    backgroundContext.strokeStyle = major
      ? "rgba(91, 62, 34, 0.62)"
      : "rgba(91, 62, 34, 0.38)";
    backgroundContext.lineWidth = major ? 1.2 : 0.7;
    backgroundContext.stroke();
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

function update(deltaSeconds) {
  // Add fixed-step game logic here.
}

function render() {
  context.clearRect(0, 0, canvasWidth, canvasHeight);
  if (backgroundCanvas) {
    context.drawImage(backgroundCanvas, 0, 0, canvasWidth, canvasHeight);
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

window.addEventListener("resize", resizeCanvas);
resizeCanvas();
window.requestAnimationFrame(frame);