require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();

app.use(cors({
    origin: '*',
    methods: ['POST', 'GET', 'OPTIONS'],
    allowedHeaders: ['Content-Type']
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const apiKeys = process.env.GEMINI_KEYS ? process.env.GEMINI_KEYS.split(',').map(k => k.trim()).filter(Boolean) : [];
let currentKeyIndex = 0;

// ─── МОДЕЛІ ───────────────────────────────────────────────────────────────────
// Базова модель і запасні — як і раніше (змінні середовища працюють так само).
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-2.5-flash-lite,gemini-2.5-flash')
    .split(',').map(m => m.trim()).filter(Boolean);
const DEFAULT_CHAIN = [MODEL, ...FALLBACK_MODELS.filter(m => m !== MODEL)];

// Необов'язкове поле "task" у запиті дозволяє обрати головну модель під задачу.
// Старий клієнт task не шле — тоді працює DEFAULT_CHAIN, як раніше.
// Кожну модель можна перевизначити змінною середовища, не чіпаючи код.
const TASK_PRIMARY = {
    desc:      process.env.GEMINI_MODEL_DESC      || 'gemini-3.5-flash', // HTML-опис, найважливіша якість
    translate: process.env.GEMINI_MODEL_TRANSLATE || MODEL,              // переклад УКР → РУС
    seo:       process.env.GEMINI_MODEL_SEO       || MODEL,
    name:      process.env.GEMINI_MODEL_NAME      || MODEL,
    insta:     process.env.GEMINI_MODEL_INSTA     || MODEL,
};

function chainFor(task) {
    const primary = TASK_PRIMARY[task];
    if (!primary) return DEFAULT_CHAIN;
    return [primary, ...DEFAULT_CHAIN.filter(m => m !== primary)];
}

// ─── ТАЙМАУТИ ─────────────────────────────────────────────────────────────────
// Один запит до моделі і загальний бюджет часу на всю відповідь клієнту.
// Клієнт (HTML) чекає 150 с — загальний бюджет має бути трохи меншим за його
// таймаут, інакше ланцюжок запасних моделей не встигне відпрацювати.
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || '90000', 10);
const TOTAL_BUDGET_MS    = parseInt(process.env.TOTAL_BUDGET_MS    || '140000', 10);

const TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.1-flash-tts-preview';
const TTS_VOICE = 'Kore'; // тепла жіноча інтонація; інші: Leda, Aoede, Callirrhoe...

// Gemini TTS повертає сирий PCM (16-біт, моно) — загортаємо у WAV,
// щоб браузер міг програти файл напряму.
function pcmToWav(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
    const byteRate = sampleRate * channels * bitsPerSample / 8;
    const blockAlign = channels * bitsPerSample / 8;
    const dataSize = pcmBuffer.length;
    const buffer = Buffer.alloc(44 + dataSize);

    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20); // PCM
    buffer.writeUInt16LE(channels, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(byteRate, 28);
    buffer.writeUInt16LE(blockAlign, 32);
    buffer.writeUInt16LE(bitsPerSample, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);
    pcmBuffer.copy(buffer, 44);

    return buffer;
}

function parseSampleRate(mimeType) {
    const match = /rate=(\d+)/.exec(mimeType || '');
    return match ? parseInt(match[1], 10) : 24000;
}

// Класифікація помилки Gemini
function classifyError(err) {
    const code = err?.code, status = err?.status, msg = (err?.message || '').toLowerCase();
    if (code === 429 || status === 'RESOURCE_EXHAUSTED') return 'quota';        // ліміт ключа/проєкту → інший ключ
    if (code === 503 || status === 'UNAVAILABLE' || msg.includes('high demand') || msg.includes('overloaded'))
        return 'overloaded';                                                      // модель перевантажена → інша модель
    if (code === 404 || status === 'NOT_FOUND') return 'model_missing';          // моделі немає → інша модель
    return 'other';                                                               // невірний ключ тощо → інший ключ
}

// Збираємо текст з усіх частин відповіді (а не лише з першої) і пропускаємо
// «думки» моделі, якщо вони раптом прийшли.
function extractText(data) {
    const parts = data.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');
}

app.post('/api/generate', async (req, res) => {
    // images — необов'язкове поле: масив { mimeType, data(base64) }.
    // task    — необов'язкове поле: desc | translate | seo | name | insta.
    // Якщо їх немає, запит працює так само, як раніше.
    const { prompt, images, task } = req.body;

    if (!apiKeys.length) {
        return res.status(500).json({ ok: false, error: 'Секретные ключи не настроены' });
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
        return res.status(400).json({ ok: false, error: 'Порожній prompt' });
    }

    const parts = [{ text: prompt }];
    if (Array.isArray(images)) {
        for (const img of images.slice(0, 3)) {
            if (img && typeof img.data === 'string' && img.data.length) {
                parts.push({ inlineData: { mimeType: img.mimeType || 'image/jpeg', data: img.data } });
            }
        }
    }

    const chain = chainFor(task);
    const started = Date.now();
    const timeLeft = () => TOTAL_BUDGET_MS - (Date.now() - started);

    let retryable = false;   // були перевантаження/таймаути → клієнту варто повторити
    let lastError = '';

    outer:
    for (const model of chain) {
        let attempts = 0;

        while (attempts < apiKeys.length) {
            if (timeLeft() < 5000) {
                lastError = lastError || 'вичерпано загальний час очікування';
                retryable = true;
                break outer;
            }

            const currentKey = apiKeys[currentKeyIndex];

            try {
                const response = await fetch(
                    `${GEMINI_BASE}/models/${model}:generateContent`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': currentKey },
                        body: JSON.stringify({
                            contents: [{ parts }],
                            generationConfig: { temperature: 0.35 }
                        }),
                        signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, timeLeft()))
                    }
                );

                const data = await response.json();

                if (data.error) {
                    lastError = data.error.message || String(data.error.code);
                    const kind = classifyError(data.error);

                    if (kind === 'overloaded') {
                        // Перевантажена модель — для всіх ключів однаково, ключі НЕ перебираємо
                        console.log(`[${model}] перевантажена: ${lastError} → наступна модель`);
                        retryable = true;
                        break;
                    }
                    if (kind === 'model_missing') {
                        console.log(`[${model}] недоступна: ${lastError} → наступна модель`);
                        break;
                    }
                    console.log(`[${model}] ключ #${currentKeyIndex} ${kind === 'quota' ? 'залімітований' : 'помилка: ' + lastError}, наступний ключ...`);
                    currentKeyIndex = (currentKeyIndex + 1) % apiKeys.length;
                    attempts++;
                    continue;
                }

                const text = extractText(data);
                if (!text) {
                    // порожня відповідь (наприклад, блокування) — пробуємо іншу модель
                    lastError = 'порожня відповідь: ' + (data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || 'unknown');
                    console.log(`[${model}] ${lastError} → наступна модель`);
                    break;
                }

                // Успіх — залишаємось на цьому ключі для наступного запиту
                if (model !== chain[0]) console.log(`Відповідь отримано від запасної моделі ${model}`);
                return res.json({ ok: true, text, model });

            } catch (error) {
                lastError = error.message;
                if (error.name === 'TimeoutError' || error.name === 'AbortError') {
                    // Таймаут — проблема моделі, а не ключа: не перебираємо всі ключі
                    // (це зайняло б по REQUEST_TIMEOUT_MS на кожен), а йдемо до наступної моделі.
                    console.log(`[${model}] таймаут → наступна модель`);
                    retryable = true;
                    break;
                }
                console.log(`[${model}] ключ #${currentKeyIndex} виняток: ${error.message}`);
                currentKeyIndex = (currentKeyIndex + 1) % apiKeys.length;
                attempts++;
            }
        }
    }

    res.status(retryable ? 503 : 500).json({
        ok: false,
        error: retryable
            ? 'Моделі Gemini перевантажені або відповідають надто довго, спробуйте ще раз за хвилину'
            : 'Все ключи недоступны: ' + lastError
    });
});

// Список моделей, доступних ключу (усі сторінки), лише з generateContent.
// Зручно перевіряти, що імена моделей у змінних середовища ще існують.
app.get('/api/models', async (req, res) => {
    if (!apiKeys.length) {
        return res.status(500).json({ ok: false, error: 'Секретные ключи не настроены' });
    }
    try {
        const all = [];
        let pageToken = '';
        do {
            const url = `${GEMINI_BASE}/models?pageSize=100` + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
            const r = await fetch(url, {
                headers: { 'x-goog-api-key': apiKeys[currentKeyIndex] },
                signal: AbortSignal.timeout(20000)
            });
            const d = await r.json();
            if (d.error) return res.status(502).json({ ok: false, error: d.error.message });
            all.push(...(d.models || []));
            pageToken = d.nextPageToken || '';
        } while (pageToken);

        const models = all
            .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
            .map(m => ({
                name: m.name.replace(/^models\//, ''),
                displayName: m.displayName,
                inputTokenLimit: m.inputTokenLimit,
                outputTokenLimit: m.outputTokenLimit,
                thinking: !!m.thinking
            }));
        res.json({ ok: true, count: models.length, models });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.post('/api/tts', async (req, res) => {
    const { text, voice } = req.body;

    if (!text || !text.trim()) {
        return res.status(400).json({ ok: false, error: 'Текст для озвучки відсутній' });
    }
    if (!apiKeys.length) {
        return res.status(500).json({ ok: false, error: 'Секретные ключи не настроены' });
    }

    const voiceName = voice || TTS_VOICE;
    let attempts = 0;

    while (attempts < apiKeys.length) {
        const currentKey = apiKeys[currentKeyIndex];

        try {
            const response = await fetch(
                `${GEMINI_BASE}/models/${TTS_MODEL}:generateContent`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': currentKey },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text }] }],
                        generationConfig: {
                            responseModalities: ['AUDIO'],
                            speechConfig: {
                                voiceConfig: { prebuiltVoiceConfig: { voiceName } }
                            }
                        }
                    }),
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
                }
            );

            const data = await response.json();

            if (data.error?.code === 429 || data.error?.status === 'RESOURCE_EXHAUSTED') {
                console.log(`TTS: ключ #${currentKeyIndex} залімітований, переходжу до наступного...`);
                currentKeyIndex = (currentKeyIndex + 1) % apiKeys.length;
                attempts++;
                continue;
            }

            if (data.error) {
                console.log(`TTS: ключ #${currentKeyIndex} помилка: ${data.error.message}`);
                currentKeyIndex = (currentKeyIndex + 1) % apiKeys.length;
                attempts++;
                continue;
            }

            const part = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
            if (!part?.data) {
                return res.status(500).json({ ok: false, error: 'Модель не повернула аудіо' });
            }

            const pcmBuffer = Buffer.from(part.data, 'base64');
            const sampleRate = parseSampleRate(part.mimeType);
            const wavBuffer = pcmToWav(pcmBuffer, sampleRate, 1, 16);

            return res.json({ ok: true, audio: wavBuffer.toString('base64'), mimeType: 'audio/wav' });

        } catch (error) {
            console.log(`TTS: ключ #${currentKeyIndex} виняток: ${error.message}`);
            currentKeyIndex = (currentKeyIndex + 1) % apiKeys.length;
            attempts++;
        }
    }

    res.status(500).json({ ok: false, error: 'Все ключи недоступны' });
});

// Перевірка що сервер живий
app.get('/health', (req, res) => {
    res.json({
        ok: true,
        keys: apiKeys.length,
        currentKey: currentKeyIndex,
        models: DEFAULT_CHAIN,
        tasks: Object.fromEntries(Object.keys(TASK_PRIMARY).map(t => [t, chainFor(t)]))
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Сервер запущен на порту ${PORT}`);
    console.log(`Завантажено ключів: ${apiKeys.length}`);
});
