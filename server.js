import "dotenv/config";
import express from "express";
import multer from "multer";
import pdf from "pdf-parse/lib/pdf-parse.js";
import rateLimit from "express-rate-limit";
import Anthropic from "@anthropic-ai/sdk";
import pg from "pg";

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));
app.use("/api", rateLimit({ windowMs: 60_000, max: 15 }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const client = new Anthropic();
const MODEL = process.env.CLAUDE_MODEL || "claude-haiku-5-5";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});

await db.query(`
  CREATE TABLE IF NOT EXISTS materials (
    id SERIAL PRIMARY KEY,
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE (subject, title)
  )
`);

async function getMaterial(id) {
  if (!id) return null;
  const m = /^db:(\d+)$/.exec(String(id));
  if (!m) return null;
  const { rows } = await db.query("SELECT content FROM materials WHERE id = $1", [m[1]]);
  return rows[0]?.content ?? null;
}

async function askText(prompt, maxTokens = 2000) {
  const msg = await client.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }],
  });
  return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

async function askJson(prompt) {
  const text = (await askText(prompt, 4000)).replace(/```json|```/g, "").trim();
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

// загрузка: сохраняет материал в базу
app.post("/api/material", upload.single("file"), async (req, res) => {
  try {
    const f = req.file;
    if (!f) return res.status(400).json({ error: "Файл не получен" });
    const isPdf = f.mimetype === "application/pdf" || f.originalname.toLowerCase().endsWith(".pdf");
    const raw = isPdf ? (await pdf(f.buffer)).text : f.buffer.toString("utf8");
    const text = raw.replace(/\u0000/g, "").normalize("NFKC").trim();
    if (text.length < 200) return res.status(400).json({ error: "В файле почти нет текста (сканы не читаются)" });

    const subject = String(req.body.subject || "Жалпы").trim().slice(0, 100) || "Жалпы";
    const fileName = Buffer.from(f.originalname, "latin1").toString("utf8");
    const title = fileName.replace(/\.(pdf|txt)$/i, "").slice(0, 200);

    const { rows } = await db.query(
      `INSERT INTO materials (subject, title, content) VALUES ($1, $2, $3)
       ON CONFLICT (subject, title) DO UPDATE SET content = EXCLUDED.content
       RETURNING id`,
      [subject, title, text.slice(0, 60000)]
    );
    res.json({ materialId: "db:" + rows[0].id, subject, title });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось прочитать файл: " + e.message });
  }
});

// список сохранённых материалов
app.get("/api/library", async (req, res) => {
  try {
    const { rows } = await db.query("SELECT id, subject, title FROM materials ORDER BY subject, title");
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось загрузить список" });
  }
});

// выбор материала из списка
app.post("/api/library/:id", async (req, res) => {
  try {
    const materialId = "db:" + req.params.id;
    if (!(await getMaterial(materialId))) return res.status(404).json({ error: "Материал не найден" });
    res.json({ materialId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось открыть материал" });
  }
});

// чат
app.post("/api/chat", async (req, res) => {
  try {
    const { materialId, message } = req.body;
    const history = Array.isArray(req.body.history) ? req.body.history : [];
    const text = await getMaterial(materialId);
    if (!text) return res.status(404).json({ error: "Материал не найден. Выберите или загрузите файл." });
    if (!message || typeof message !== "string") return res.status(400).json({ error: "Пустой вопрос" });
    const past = history
      .slice(-10)
      .map((m) => (m.role === "user" ? "Студент" : "Помощник") + ": " + String(m.content).slice(0, 2000))
      .join("\n");
    const reply = await askText(`Ты помощник, который объясняет студенту материал.
Отвечай на языке вопроса студента (казахский или русский), просто и по шагам, не длиннее примерно 200 слов.
Опирайся прежде всего на материал ниже и, если можешь, укажи раздел или страницу.
Если ответа в материале нет, прямо скажи об этом, а потом кратко объясни общими знаниями и отметь, что это не из материала.
Формулы пиши обычными символами (x^2, y', C1), без специальных математических Unicode-символов и без markdown-заголовков.

МАТЕРИАЛ:
${text}

ПРЕДЫДУЩИЙ ДИАЛОГ:
${past || "(пока пусто)"}

ВОПРОС СТУДЕНТА: ${message.slice(0, 2000)}`);
    res.json({ reply: reply.trim() });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось получить ответ" });
  }
});

// тест
app.post("/api/quiz", async (req, res) => {
  try {
    const { materialId, weakTopics = [] } = req.body;
    const text = await getMaterial(materialId);
    if (!text) return res.status(404).json({ error: "Материал не найден" });
    const focus = weakTopics.length
      ? `Сделай вопросы ТОЛЬКО по темам: ${weakTopics.join(", ")}. Вопросы должны быть новыми.`
      : "Охвати основные темы материала.";
    const data = await askJson(`Ты составляешь тест строго по материалу ниже, на языке материала. ${focus}
Верни ТОЛЬКО JSON такого вида:
{"questions":[{"topic":"тема","question":"...","options":["...","...","...","..."],"correctIndex":0,"explanation":"почему это верно","source":"раздел или страница материала"}]}
Сделай 8 вопросов, у каждого ровно 4 варианта. Не используй знания вне материала. Формулы пиши обычными символами (x^2, y', C1), без специальных математических Unicode-символов.
МАТЕРИАЛ:
${text}`);
    res.json(data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось составить тест" });
  }
});

// разбор
app.post("/api/analyze", async (req, res) => {
  try {
    const { questions, answers } = req.body;
    const stats = {};
    questions.forEach((q, i) => {
      stats[q.topic] ??= { right: 0, total: 0 };
      stats[q.topic].total++;
      if (answers[i] === q.correctIndex) stats[q.topic].right++;
    });
    const topics = Object.entries(stats).map(([topic, s]) => ({ topic, percent: Math.round((100 * s.right) / s.total) }));
    const weak = topics.filter((t) => t.percent < 60).map((t) => t.topic);
    const wrong = questions
      .filter((q, i) => answers[i] !== q.correctIndex)
      .map((q) => ({ topic: q.topic, question: q.question, explanation: q.explanation, source: q.source }));
    const plan = weak.length
      ? await askJson(`Студент ошибся в этих вопросах: ${JSON.stringify(wrong)}.
Составь короткий план подготовки по слабым темам. Верни ТОЛЬКО JSON:
{"plan":[{"topic":"...","explain":"простое объяснение","practice":"что повторить","source":"..."}]}`)
      : { plan: [] };
    res.json({ topics, weak, plan: plan.plan || [] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось разобрать ответы" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Сервер запущен: http://localhost:" + PORT));
