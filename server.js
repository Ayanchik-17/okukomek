import "dotenv/config";
import express from "express";
import multer from "multer";
import pdf from "pdf-parse/lib/pdf-parse.js";
import rateLimit from "express-rate-limit";
import { GoogleGenAI } from "@google/genai";
import crypto from "crypto";

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));
app.use("/api", rateLimit({ windowMs: 60_000, max: 15 }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash"; // актуальное имя смотрите в Google AI Studio

const materials = new Map(); // для начала в памяти; позже заменить на базу данных

async function askJson(prompt) {
  const r = await ai.models.generateContent({
    model: MODEL,
    contents: prompt,
    config: { responseMimeType: "application/json" },
  });
  return JSON.parse(r.text);
}

// 1) загрузка материала (PDF или текстовый файл)
app.post("/api/material", upload.single("file"), async (req, res) => {
  try {
    const f = req.file;
    if (!f) return res.status(400).json({ error: "Файл не получен" });
    const isPdf = f.mimetype === "application/pdf" || f.originalname.toLowerCase().endsWith(".pdf");
    const text = isPdf ? (await pdf(f.buffer)).text : f.buffer.toString("utf8");
    if (text.trim().length < 200) return res.status(400).json({ error: "В файле почти нет текста (сканы не читаются)" });
    const id = crypto.randomUUID();
    materials.set(id, text.slice(0, 60000));
    res.json({ materialId: id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось прочитать файл" });
  }
});

// 2) тест: первый или повторный по слабым темам
app.post("/api/quiz", async (req, res) => {
  try {
    const { materialId, weakTopics = [] } = req.body;
    const text = materials.get(materialId);
    if (!text) return res.status(404).json({ error: "Материал не найден" });
    const focus = weakTopics.length
      ? `Сделай вопросы ТОЛЬКО по темам: ${weakTopics.join(", ")}. Вопросы должны быть новыми.`
      : "Охвати основные темы материала.";
    const data = await askJson(`Ты составляешь тест строго по материалу ниже, на языке материала. ${focus}
Верни ТОЛЬКО JSON такого вида:
{"questions":[{"topic":"тема","question":"...","options":["...","...","...","..."],"correctIndex":0,"explanation":"почему это верно","source":"раздел или страница материала"}]}
Сделай 8 вопросов, у каждого ровно 4 варианта. Не используй знания вне материала.
МАТЕРИАЛ:
${text}`);
    res.json(data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось составить тест" });
  }
});

// 3) разбор: проценты считает код, объяснения и план пишет ИИ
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
