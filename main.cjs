const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  Notification,
  Menu,
  Tray,
  nativeImage
} = require("electron");

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const Papa = require("papaparse");
const writeAtomic = require("write-file-atomic");

let windowMain;
let tray;
let dataFile;
let backupDir;
let memory;
let fsrsLib;
let scheduler;
let voiceProcess;

const DAY = 86400000;

function makeDefaultData() {
  return {
    version: 1,

    settings: {
      theme: "dark",
      accent: "#818cf8"
    },

    decks: [
      {
        id: randomUUID(),
        name: "English / Vocabulary",
        algorithm: "fsrs",
        reminder: "",
        color: "#818cf8"
      },
      {
        id: randomUUID(),
        name: "دانشگاه / عمومی",
        algorithm: "leitner",
        reminder: "",
        color: "#2dd4bf"
      }
    ],

    cards: [],
    logs: [],
    maps: [],
    images: {}
  };
}

function localDateKey(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")
  ].join("-");
}

function validData(data) {
  return (
    data &&
    data.version === 1 &&
    Array.isArray(data.cards) &&
    Array.isArray(data.decks) &&
    Array.isArray(data.logs) &&
    Array.isArray(data.maps) &&
    data.settings &&
    typeof data.images === "object" &&
    data.images !== null
  );
}

function persist(data) {
  if (!validData(data)) {
    throw new Error("Invalid library structure");
  }

  const json = JSON.stringify(data);

  writeAtomic.sync(dataFile, json, {
    encoding: "utf8"
  });

  memory = data;
}

function backup() {
  if (!memory) return;

  const destination = path.join(
    backupDir,
    `Memora-${localDateKey()}.json`
  );

  if (!fs.existsSync(destination)) {
    writeAtomic.sync(
      destination,
      JSON.stringify(memory),
      { encoding: "utf8" }
    );
  }

  const backups = fs.readdirSync(backupDir)
    .filter(name => /^Memora-\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort()
    .reverse();

  for (const filename of backups.slice(14)) {
    fs.unlinkSync(path.join(backupDir, filename));
  }
}

function initializeStorage() {
  const directory = app.getPath("userData");

  dataFile = path.join(directory, "library.json");
  backupDir = path.join(directory, "backups");

  fs.mkdirSync(backupDir, {
    recursive: true
  });

  if (fs.existsSync(dataFile)) {
    const raw = fs.readFileSync(dataFile, "utf8");
    const parsed = JSON.parse(raw);

    if (!validData(parsed)) {
      throw new Error("Library validation failed");
    }

    memory = parsed;
  } else {
    persist(makeDefaultData());
  }

  backup();
}

function formatInterval(milliseconds) {
  const minutes = Math.max(
    1,
    Math.round(milliseconds / 60000)
  );

  if (minutes < 60) {
    return `${minutes} دقیقه`;
  }

  if (minutes < 1440) {
    return `${Math.round(minutes / 60)} ساعت`;
  }

  const days = Math.round(minutes / 1440);

  if (days < 30) return `${days} روز`;

  if (days < 365) {
    return `${Math.round(days / 30)} ماه`;
  }

  return `${(days / 365).toFixed(1)} سال`;
}

function scheduleLeitner(card, now) {
  const intervals = [1, 2, 4, 8, 15, 30, 60];
  const box = Math.max(0, Math.min(6, card.box || 0));

  const result = {};

  [1, 2, 3, 4].forEach(rating => {
    let nextBox;

    if (rating === 1) nextBox = 0;
    if (rating === 2) nextBox = box;
    if (rating === 3) nextBox = Math.min(6, box + 1);
    if (rating === 4) nextBox = Math.min(6, box + 2);

    const interval =
      rating === 1
        ? 10 * 60000
        : intervals[nextBox] * DAY;

    result[rating] = {
      due: now + interval,
      box: nextBox,
      interval: formatInterval(interval),
      fsrs: null
    };
  });

  return result;
}

function scheduleFSRS(card, timestamp) {
  const now = new Date(timestamp);

  let source;

  if (card.fsrs) {
    source = {
      ...card.fsrs,
      due: new Date(card.fsrs.due),
      last_review: card.fsrs.last_review
        ? new Date(card.fsrs.last_review)
        : undefined
    };
  } else {
    source = fsrsLib.createEmptyCard(now);
  }

  const options = scheduler.repeat(source, now);
  const result = {};

  [1, 2, 3, 4].forEach(rating => {
    const next = options[rating].card;
    const due = new Date(next.due).getTime();

    result[rating] = {
      due,
      box: card.box || 0,
      interval: formatInterval(due - timestamp),
      fsrs: JSON.parse(JSON.stringify(next))
    };
  });

  return result;
}

function detectImport(text) {
  text = String(text || "")
    .replace(/^\uFEFF/, "")
    .trim();

  if (!text) return [];

  if (text.startsWith("{") || text.startsWith("[")) {
    const parsed = JSON.parse(text);

    const list = Array.isArray(parsed)
      ? parsed
      : parsed.cards;

    if (!Array.isArray(list)) {
      throw new Error("JSON must contain a cards array");
    }

    return list.map(item => ({
      front: String(
        item.front ?? item.question ?? item.word ?? ""
      ).trim(),

      back: String(
        item.back ?? item.answer ?? item.meaning ?? ""
      ).trim(),

      example: String(item.example ?? ""),
      hint: String(item.hint ?? ""),

      tags: Array.isArray(item.tags)
        ? item.tags.map(String)
        : []
    })).filter(item => item.front && item.back);
  }

  const qa = [
    ...text.matchAll(
      /^Q:\s*(.+)\r?\nA:\s*(.+)$/gim
    )
  ];

  if (qa.length) {
    return qa.map(match => ({
      front: match[1].trim(),
      back: match[2].trim()
    }));
  }

  const markdown = [
    ...text.matchAll(
      /\*\*Front:\*\*\s*([^\r\n]+)\s*\*\*Back:\*\*\s*([^\r\n]+)/gi
    )
  ];

  if (markdown.length) {
    return markdown.map(match => ({
      front: match[1].trim(),
      back: match[2].trim()
    }));
  }

  const first = text.split(/\r?\n/)[0];

  const delimiter =
    first.includes("\t") ? "\t" :
    first.includes("|") ? "|" :
    first.includes("::") ? "::" :
    first.includes(";") ? ";" : ",";

  const result = Papa.parse(text, {
    delimiter,
    skipEmptyLines: "greedy"
  });

  const rows = result.data;

  if (rows.length) {
    const firstCell = String(rows[0][0] || "")
      .trim()
      .toLowerCase();

    if (
      ["front", "question", "word", "سؤال", "کلمه"]
        .includes(firstCell)
    ) {
      rows.shift();
    }
  }

  return rows.map(row => ({
    front: String(row[0] || "").trim(),
    back: String(row[1] || "").trim(),
    example: String(row[2] || "").trim()
  })).filter(item => item.front && item.back);
}

function speakWindows(text) {
  text = String(text || "").trim().slice(0, 5000);

  if (!text) return;

  if (voiceProcess) {
    try {
      voiceProcess.kill();
    } catch {}
  }

  const language = /[\u0600-\u06FF]/.test(text)
    ? "fa"
    : "en";

  const encoded = Buffer.from(text, "utf8")
    .toString("base64");

  const script = `
    Add-Type -AssemblyName System.Speech

    $speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer

    $inputText = [Console]::ReadLine()

    $text = [Text.Encoding]::UTF8.GetString(
      [Convert]::FromBase64String($inputText)
    )

    $voices = $speaker.GetInstalledVoices()

    $match = $voices | Where-Object {
      $_.Enabled -and
      $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq '${language}'
    } | Select-Object -First 1

    if ($match) {
      $speaker.SelectVoice($match.VoiceInfo.Name)
      $speaker.Rate = -1
      $speaker.Speak($text)
      $speaker.Dispose()
    } else {
      exit 3
    }
  `;

  const command = Buffer.from(
    script,
    "utf16le"
  ).toString("base64");

  const child = spawn("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    command
  ], {
    windowsHide: true
  });

  voiceProcess = child;

  child.stdin.on("error", () => {});
  child.stdin.end(encoded + "\n");

  child.on("error", () => {
    windowMain?.webContents.send(
      "voice-error",
      "موتور صوتی ویندوز در دسترس نیست."
    );
  });

  child.on("exit", code => {
    if (voiceProcess === child) voiceProcess = null;

    if (code === 3) {
      windowMain?.webContents.send(
        "voice-error",
        "صدای مناسب این زبان در ویندوز نصب نشده است."
      );
    }
  });
}

function showWindow() {
  if (!windowMain) return;

  windowMain.show();
  windowMain.restore();
  windowMain.focus();
}

function createWindow() {
  windowMain = new BrowserWindow({
    width: 1400,
    height: 900,

    minWidth: 960,
    minHeight: 680,

    backgroundColor: "#0b1120",
    title: "Memora",
    autoHideMenuBar: true,

    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  windowMain.loadFile(
    path.join(__dirname, "index.html")
  );

  windowMain.webContents.setWindowOpenHandler(() => ({
    action: "deny"
  }));

  windowMain.webContents.on("will-navigate", event => {
    event.preventDefault();
  });

  windowMain.on("closed", () => {
    windowMain = null;
  });
}

function createTray() {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;

      const inside =
        Math.hypot(x - 16, y - 16) < 15;

      const letter =
        (x === 9 || x === 10 || x === 21 || x === 22) &&
        y >= 9 && y <= 23 ||
        Math.abs(y - (x + 1)) < 1.5 &&
        x >= 10 && x <= 16 ||
        Math.abs(y - (32 - x)) < 1.5 &&
        x >= 16 && x <= 22;

      pixels[i] = letter ? 255 : 248;
      pixels[i + 1] = letter ? 255 : 100;
      pixels[i + 2] = letter ? 255 : 99;
      pixels[i + 3] = inside ? 255 : 0;
    }
  }

  const image = nativeImage.createFromBitmap(
    pixels,
    { width: size, height: size }
  );

  tray = new Tray(image);
  tray.setToolTip("Memora");

  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "Open Memora",
        click: showWindow
      },
      {
        label: "Exit",
        click: () => app.quit()
      }
    ])
  );

  tray.on("double-click", showWindow);
}

const notified = new Set();

function checkReminders() {
  if (!memory || !Notification.isSupported()) return;

  const now = new Date();

  const time =
    String(now.getHours()).padStart(2, "0") +
    ":" +
    String(now.getMinutes()).padStart(2, "0");

  for (const deck of memory.decks) {
    if (!deck.reminder || deck.reminder !== time) {
      continue;
    }

    const key = `${localDateKey()}-${deck.id}`;

    if (notified.has(key)) continue;

    const count = memory.cards.filter(card =>
      card.deckId === deck.id &&
      card.due <= Date.now()
    ).length;

    if (!count) continue;

    notified.add(key);

    const notification = new Notification({
      title: "Memora — زمان مطالعه",
      body: `${deck.name}\n${count} فلش‌کارت آماده مرور است.`
    });

    notification.on("click", showWindow);
    notification.show();
  }
}

function registerHandlers() {
  ipcMain.handle("load", () => memory);

  ipcMain.handle("save", (_, data) => {
    persist(data);
    return true;
  });

  ipcMain.handle(
    "schedule",
    (_, card, algorithm) => {
      const now = Date.now();

      if (algorithm === "leitner") {
        return scheduleLeitner(card, now);
      }

      return scheduleFSRS(card, now);
    }
  );

  ipcMain.handle("parse-import", (_, text) => {
    if (typeof text !== "string" || text.length > 10000000) {
      throw new Error("Import is too large");
    }

    return detectImport(text);
  });

  ipcMain.handle("export", async (_, content, name) => {
    const result = await dialog.showSaveDialog(
      windowMain,
      {
        defaultPath: String(name || "Memora.json"),
        filters: [
          {
            name: "JSON",
            extensions: ["json"]
          }
        ]
      }
    );

    if (result.canceled || !result.filePath) {
      return false;
    }

    await fs.promises.writeFile(
      result.filePath,
      String(content),
      "utf8"
    );

    return true;
  });

  ipcMain.handle("speak", (_, text) => {
    speakWindows(text);
    return true;
  });

  ipcMain.handle("hide", () => {
    windowMain.hide();
  });

  ipcMain.handle("backup", () => {
    const filename = path.join(
      backupDir,
      `Manual-${Date.now()}.json`
    );

    writeAtomic.sync(
      filename,
      JSON.stringify(memory),
      { encoding: "utf8" }
    );

    return filename;
  });

  ipcMain.handle("restore", async () => {
    const result = await dialog.showOpenDialog(
      windowMain,
      {
        title: "Restore Memora Backup",
        properties: ["openFile"],
        filters: [
          {
            name: "Memora Backup",
            extensions: ["json"]
          }
        ]
      }
    );

    if (result.canceled) return null;

    const file = result.filePaths[0];

    const raw = await fs.promises.readFile(
      file,
      "utf8"
    );

    const content = JSON.parse(raw);

    if (!validData(content)) {
      throw new Error("Invalid Memora backup");
    }

    const oldBackup = path.join(
      backupDir,
      `Before-Restore-${Date.now()}.json`
    );

    writeAtomic.sync(
      oldBackup,
      JSON.stringify(memory),
      { encoding: "utf8" }
    );

    persist(content);

    return memory;
  });
}

const locked = app.requestSingleInstanceLock();

if (!locked) {
  app.quit();
} else {
  app.on("second-instance", showWindow);

  app.whenReady().then(async () => {
    app.setAppUserModelId("com.memora.desktop");

    fsrsLib = await import("ts-fsrs");

    scheduler = fsrsLib.fsrs({
      request_retention: 0.9,
      enable_fuzz: false
    });

    initializeStorage();
    registerHandlers();
    createWindow();
    createTray();

    setInterval(checkReminders, 15000);

    setInterval(() => {
      try {
        backup();
      } catch (error) {
        console.error(error);
      }
    }, 3600000);

  }).catch(error => {
    dialog.showErrorBox(
      "Memora Startup Error",
      String(error.stack || error)
    );

    app.quit();
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", () => {
    if (voiceProcess) {
      try {
        voiceProcess.kill();
      } catch {}
    }
  });
}
