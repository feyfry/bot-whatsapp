import WAWebJS from 'whatsapp-web.js';
const { Client, LocalAuth, MessageMedia } = WAWebJS;
import qrcodeTerminal from 'qrcode-terminal';
import {
    config
} from 'dotenv';
import {
    fileURLToPath
} from 'url';
import {
    dirname
} from 'path';
import sharp from 'sharp';
import ffmpeg from 'fluent-ffmpeg';
import fs from 'fs';
import {
    promisify
} from 'util';
import {
    tmpdir
} from 'os';
import {
    join
} from 'path';
import axios from 'axios';
import FormData from 'form-data';
import {
    GoogleGenerativeAI
} from '@google/generative-ai';

// Dynamic import for FFmpeg
const ffmpegInstaller = await import('@ffmpeg-installer/ffmpeg');
const ffmpegPath = ffmpegInstaller.default.path;
ffmpeg.setFfmpegPath(ffmpegPath);

console.log('FFmpeg Path:', ffmpegPath);

const writeFileAsync = promisify(fs.writeFile);
const unlinkAsync = promisify(fs.unlink);
const mkdirAsync = promisify(fs.mkdir);
const readFileAsync = promisify(fs.readFile);

// Get directory name for ES modules
const __filename = fileURLToPath(
    import.meta.url);
const __dirname = dirname(__filename);

// Load environment variables
config();

// Initialize Gemini AI
const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);
const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash"
});
// Load khodam data
const khodamData = JSON.parse(fs.readFileSync(join(__dirname, 'khodam-data.json'), 'utf8'));

// Store ongoing conversations untuk AI
const conversations = new Map();

// Buat temporary directory untuk processing
const tempDir = join(tmpdir(), 'whatsapp-sticker-temp');
if (!fs.existsSync(tempDir)) {
    await mkdirAsync(tempDir);
}

// Initialize WhatsApp client
const client = new Client({
    authStrategy: new LocalAuth({
        dataPath: `${__dirname}/.wwebjs_auth`,
        clientId: 'fey-bot'
    }),
    puppeteer: {
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu'
        ],
        headless: true,
        timeout: 60000
    }
});

// Authentication event handlers
client.on('authenticated', () => {
    console.log('Client is authenticated!');
});

client.on('auth_failure', msg => {
    console.error('Authentication failed:', msg);
});

client.on('disconnected', (reason) => {
    console.log('Client was disconnected:', reason);
});

// Define commands dan tags
const STICKER_COMMANDS = {
    HELP: '!help',
    STICKER: '!sticker',
    STICKER_NO_BG: '!snobg',
    STICKER_CROP: '!scrop',
    STICKER_CIRCLE: '!scircle',
    GIF_STICKER: '!sgif',
};

const AI_TAGS = ['/fey', '/icibos'];

const KHODAM_COMMANDS = {
    HELP: '-help-khodam',
    CHECK: '-summon-khodam'
};

const QUIZIZZ_COMMANDS = {
    HELP: '#help-quiz',
    FETCH: '#fetch-quiz'
};


// Text helpers (normalize / parse commands)
const DEBUG_LOG = process.env.DEBUG_BOT === '1';

function normalizeText(text = '') {
    return String(text)
        // remove common invisible direction marks that sometimes appear in WhatsApp
        .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
        .trim();
}

function parseCommand(text) {
    const raw = normalizeText(text);
    if (!raw) return { raw: '', command: '', args: '', lower: '' };
    const parts = raw.split(/\s+/);
    const command = (parts[0] || '').toLowerCase();
    const args = parts.slice(1).join(' ').trim();
    return { raw, command, args, lower: raw.toLowerCase() };
}
// Helper function untuk processing gambar
async function processImage(media, options = {}) {
    const tempFile = join(tempDir, `temp-${Date.now()}.png`);
    let imageBuffer = Buffer.from(media.data, 'base64');
    let sharpImage = sharp(imageBuffer);

    if (options.removeBackground) {
        try {
            const tempInputFile = join(tempDir, `input-${Date.now()}.png`);
            await writeFileAsync(tempInputFile, imageBuffer);

            const form = new FormData();
            form.append('size', 'auto');
            form.append('image_file', fs.createReadStream(tempInputFile), 'image.png');

            const response = await axios({
                method: 'post',
                url: 'https://api.remove.bg/v1.0/removebg',
                data: form,
                headers: {
                    ...form.getHeaders(),
                    'X-Api-Key': process.env.REMOVE_BG_API_KEY,
                },
                responseType: 'arraybuffer'
            });

            await unlinkAsync(tempInputFile);
            imageBuffer = Buffer.from(response.data);
            sharpImage = sharp(imageBuffer);
        } catch (error) {
            console.error('Error removing background:', error);
            if (error.response) {
                console.error('API Response:', error.response.data.toString());
            }
            throw new Error('Gagal menghapus latar belakang. Silakan coba lagi nanti ya.');
        }
    }

    if (options.circle) {
        sharpImage = sharpImage
            .resize(500, 500)
            .composite([{
                input: Buffer.from(`<svg><circle cx="250" cy="250" r="250"/></svg>`),
                blend: 'dest-in'
            }]);
    }

    if (options.crop) {
        sharpImage = sharpImage.resize(500, 500, {
            fit: 'cover',
            position: 'center'
        });
    }

    await sharpImage.toFile(tempFile);
    const processedImage = MessageMedia.fromFilePath(tempFile);
    await unlinkAsync(tempFile);
    return processedImage;
}

// Helper function untuk processing video/gif
async function processVideoOrGif(media, isGif = false) {
    try {
        console.log('Checking media object:', {
            hasMedia: !!media,
            hasData: !!media?.data,
            mimeType: media?.mimetype,
            size: media?.data?.length
        });

        if (!media || !media.data) {
            throw new Error('Invalid media data');
        }

        if (!media.mimetype || !media.mimetype.startsWith('video/')) {
            throw new Error(`Invalid media type: ${media.mimetype}`);
        }

        const inputFile = join(tempDir, `input-${Date.now()}.${isGif ? 'gif' : 'mp4'}`);
        const outputFile = join(tempDir, `output-${Date.now()}.webp`);

        console.log('Processing video/gif...');
        console.log('Input file:', inputFile);
        console.log('Output file:', outputFile);
        console.log('FFmpeg path:', ffmpegPath);

        try {
            await writeFileAsync(inputFile, Buffer.from(media.data, 'base64'));
            console.log('Media file written successfully');
        } catch (writeError) {
            console.error('Error writing file:', writeError);
            throw new Error('Failed to write media file');
        }

        return new Promise((resolve, reject) => {
            ffmpeg(inputFile)
                .setFfmpegPath(ffmpegPath)
                .setDuration(8)
                .addOutputOptions([
                    '-vcodec', 'libwebp',
                    '-vf', 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,setsar=1:1,fps=15',
                    '-lossless', '0',
                    '-compression_level', '6',
                    '-q:v', '50',
                    '-loop', '0',
                    '-preset', 'picture',
                    '-an',
                    '-vsync', '0',
                    '-s', '512:512'
                ])
                .toFormat('webp')
                .on('start', (command) => {
                    console.log('FFmpeg process started:', command);
                })
                .on('progress', (progress) => {
                    console.log('Processing: ' + (progress.percent || 0) + '% done');
                })
                .on('end', async () => {
                    console.log('FFmpeg processing completed');
                    try {
                        const processedMedia = MessageMedia.fromFilePath(outputFile);
                        await unlinkAsync(inputFile);
                        await unlinkAsync(outputFile);
                        resolve(processedMedia);
                    } catch (err) {
                        console.error('Error in end handler:', err);
                        reject(err);
                    }
                })
                .on('error', async (err) => {
                    console.error('FFmpeg error:', err);
                    try {
                        await unlinkAsync(inputFile).catch(e => console.error('Error deleting input:', e));
                        await unlinkAsync(outputFile).catch(e => console.error('Error deleting output:', e));
                    } catch (e) {
                        console.error('Error in cleanup:', e);
                    }
                    reject(err);
                })
                .save(outputFile);
        });
    } catch (error) {
        console.error('Error in processVideoOrGif:', error);
        throw error;
    }
}

// Helper functions untuk khodam
function getRandomItem(array) {
    return array[Math.floor(Math.random() * array.length)];
}

function generateKhodamProfile(name) {
    const khodam = getRandomItem(khodamData.khodam);
    const sifat = getRandomItem(khodamData.sifat_khodam);
    const kekuatan = getRandomItem(khodamData.kekuatan);
    const kelemahan = getRandomItem(khodamData.kelemahan);

    return `KHODAM CHECK

Nama: ${name}
Khodam: "${khodam}"

Sifat:
${sifat}

Kekuatan:
${kekuatan}

Kelemahan:
${kelemahan}

Catatan: hanya hiburan.`;
}

// Helper functions untuk Quizizz
async function getQuizData(quizId) {
    const url = `https://quizizz.com/_api/main/quiz/${quizId}`;
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        'Accept': 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
        'Origin': 'https://quizizz.com',
        'Referer': 'https://quizizz.com/',
        'sec-ch-ua': '"Not A(Brand";v="99", "Google Chrome";v="121", "Chromium";v="121"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
    };

    try {
        const response = await axios.get(url, {
            headers,
            validateStatus: function (status) {
                return status >= 200 && status < 500;
            }
        });

        if (response.status !== 200 || !response.data?.data?.quiz?.info) {
            throw new Error(response.data?.message || 'Quiz tidak ditemukan atau bersifat private');
        }

        const data = response.data;
        const quizInfo = {
            name: data.data.quiz.info.name || 'Untitled Quiz',
            questions: []
        };

        // Process questions
        for (const question of data.data.quiz.info.questions) {
            try {
                const qData = {
                    question: '',
                    options: [],
                    correct: []
                };

                // Handle question text/media
                if (question.structure?.query) {
                    const query = question.structure.query;

                    // Handle text
                    if (query.text) {
                        qData.question = query.text;
                    }

                    // Handle media
                    if (query.media && query.media.length > 0) {
                        const media = query.media[0];
                        const mediaType = media.type || 'unknown';

                        // Add media type indicator to question
                        if (mediaType === 'audio') {
                            qData.question = '[Audio Question] ' + (qData.question || '');
                        } else if (mediaType === 'image') {
                            qData.question = '[Image Question] ' + (qData.question || '');
                        } else if (mediaType === 'video') {
                            qData.question = '[Video Question] ' + (qData.question || '');
                        }

                        // If question is empty but has media text, use that
                        if (!qData.question && media.text) {
                            qData.question = media.text;
                        }
                    }

                    // If still empty, provide default text
                    if (!qData.question.trim()) {
                        qData.question = `[${question.type || 'Media'} Question]`;
                    }
                }

                // Get options dengan pengecekan media
                const options = question.structure?.options || question.options || [];
                options.forEach((option, i) => {
                    let optionText = '';

                    if (typeof option === 'string') {
                        optionText = option;
                    } else if (option.text) {
                        optionText = option.text;
                    } else if (option.media ?. [0] ?.text) {
                        optionText = option.media[0].text;
                    } else if (option.media ?. [0] ?.type) {
                        // Handle media options
                        const mediaType = option.media[0].type;
                        optionText = `[${mediaType.charAt(0).toUpperCase() + mediaType.slice(1)} Option]`;
                    } else {
                        optionText = '[Media Option]';
                    }

                    qData.options.push({
                        text: optionText,
                        letter: String.fromCharCode(65 + i)
                    });
                });

                // Get correct answers
                let correctIndices = null;
                if (Array.isArray(question.correct)) {
                    correctIndices = question.correct;
                } else if (Array.isArray(question.structure ?.correct)) {
                    correctIndices = question.structure.correct;
                } else if (typeof question.answer === 'number') {
                    correctIndices = [question.answer];
                } else if (typeof question.structure ?.answer === 'number') {
                    correctIndices = [question.structure.answer];
                } else if (Array.isArray(question.answer)) {
                    correctIndices = question.answer;
                } else if (Array.isArray(question.structure ?.answer)) {
                    correctIndices = question.structure.answer;
                }

                if (correctIndices !== null) {
                    correctIndices = Array.isArray(correctIndices) ? correctIndices : [correctIndices];
                    correctIndices.forEach(idx => {
                        if (idx >= 0 && idx < qData.options.length) {
                            qData.correct.push(String.fromCharCode(65 + idx));
                        }
                    });
                }

                // Only add question if it has options
                if (qData.options.length > 0) {
                    quizInfo.questions.push(qData);
                }

            } catch (questionError) {
                console.error('Error processing question:', questionError);
                continue;
            }
        }

        if (quizInfo.questions.length === 0) {
            throw new Error('Tidak ada pertanyaan yang bisa diproses dari quiz ini');
        }

        return quizInfo;
    } catch (error) {
        console.error('Quiz fetch error:', error);
        throw new Error(error.message || 'Gagal mengambil data quiz');
    }
}

function extractQuizId(url) {
    try {
        if (url.includes('/quiz/')) {
            return url.split('/quiz/')[1].split('/')[0];
        } else if (url.includes('game/')) {
            return url.split('game/')[1].split('?')[0];
        }
        return url;
    } catch {
        return url;
    }
}

function cleanHtmlTags(text) {
    // Remove <br/> and <br> with newline
    text = text.replace(/<br\/?>/g, '\n');
    // Remove all other HTML tags
    text = text.replace(/<[^>]+>/g, '');
    // Remove multiple consecutive newlines
    text = text.replace(/\n\s*\n/g, '\n');
    // Remove excess whitespace
    text = text.replace(/\s+/g, ' ').trim();
    return text;
}

function formatQuizResponse(quizInfo) {
    let response = `QUIZIZZ ANSWERS\n\n`;
    response += `*Quiz:* ${quizInfo.name}\n`;
    response += `${'─'.repeat(40)}\n\n`;

    quizInfo.questions.forEach((q, i) => {
        response += `*Question ${i + 1}:* ${cleanHtmlTags(q.question)}\n\n`;
        response += '*Options:*\n';
        q.options.forEach(opt => {
            response += `${opt.letter}. ${cleanHtmlTags(opt.text)}\n`;
        });

        const correctAnswers = q.correct.map(letter => {
            const option = q.options.find(opt => opt.letter === letter);
            return option ? `${letter} - ${cleanHtmlTags(option.text)}` : letter;
        });

        response += `\n*Correct Answer(s):* ${correctAnswers.join(', ') || 'Not available'}\n`;
        response += `${'─'.repeat(40)}\n\n`;
    });

    response += `Created by Fey`;

    return response;
}

// Handle incoming messages
client.on('message', async (message) => {
    try {
        // Ignore messages sent by the bot itself
        if (message.fromMe) return;

        const { raw, command, args, lower } = parseCommand(message.body);
        if (!raw) return;

        if (DEBUG_LOG) {
            console.log('Incoming:', {
                from: message.from,
                author: message.author,
                type: message.type,
                hasMedia: message.hasMedia,
                body: raw
            });
        }

        // AI tags: /fey or /icibos
        const aiTag = AI_TAGS.find(tag => lower.startsWith(tag.toLowerCase()));
        if (aiTag) {
            const prompt = raw.slice(aiTag.length).trim();

            if (!prompt) {
                await message.reply(`Format: ${aiTag} <pertanyaan>\nContoh: ${aiTag} jelasin apa itu JavaScript`);
                return;
            }

            if (!prompt) {
                await message.reply('Please provide a question or prompt after the AI tag.');
                return;
            }

            const chatId = message.from;
            const conversation = conversations.get(chatId) || [];
            const history = conversation.map(msg => ({
                role: msg.role === "user" ? "user" : "model",
                parts: [{
                    text: msg.content
                }],
            }));

            const chat = await message.getChat();
            await chat.sendStateTyping();

            try {
                const chatSession = model.startChat({
                    history: history,
                    generationConfig: {
                        maxOutputTokens: 1000,
                        temperature: 0.7,
                    },
                });

                const result = await chatSession.sendMessage(prompt);
                const aiResponse = result.response.text();

                conversation.push({
                    role: "user",
                    content: prompt
                }, {
                    role: "assistant",
                    content: aiResponse
                });

                if (conversation.length > 20) {
                    conversation.splice(0, 2);
                }

                conversations.set(chatId, conversation);
                await chat.clearState();
                await message.reply(aiResponse);

            } catch (chatError) {
                console.error('Chat Error:', chatError);
                const result = await model.generateContent(prompt);
                const aiResponse = result.response.text();
                await message.reply(aiResponse);
            }

            return;
        }

        // Handle Khodam Commands
        if (command === KHODAM_COMMANDS.HELP) {
            const khodamHelpMessage = `FEY BOT — Khodam (Hiburan)

1) -summon-khodam <nama>
   Cek “khodam” secara acak.
   Contoh: -summon-khodam Fey

2) -help-khodam
   Tampilkan pesan bantuan ini.

Catatan:
- Hasil bersifat acak dan hanya untuk hiburan.`;

            await message.reply(khodamHelpMessage);
            return;
        }

        if (command === KHODAM_COMMANDS.CHECK) {
            const nameArg = args;
            if (!nameArg) {
                await message.reply('Masukkan nama untuk cek khodam.\nContoh: -summon-khodam Fey');
                return;
            }

            const chat = await message.getChat();
            await chat.sendStateTyping();

            // Add a short delay for effect
            await new Promise(resolve => setTimeout(resolve, 1200));

            const khodamProfile = generateKhodamProfile(nameArg);
            await message.reply(khodamProfile);
            await chat.clearState();
            return;
        }

        // Handle Quizizz Commands
        if (command === QUIZIZZ_COMMANDS.HELP) {
            const quizHelpMessage = `FEY BOT — Quizizz Fetcher

1) #fetch-quiz <URL atau ID>
   Mengambil informasi/soal dari Quizizz/Wayground yang dapat diakses.
   Contoh:
   - #fetch-quiz https://wayground.com/join/quiz/<ID>/start
   - #fetch-quiz <ID>

2) #help-quiz
   Tampilkan pesan bantuan ini.

Catatan:
- Quiz private atau yang membutuhkan login tertentu mungkin tidak bisa diambil.`;

            await message.reply(quizHelpMessage);
            return;
        }

        if (command === QUIZIZZ_COMMANDS.FETCH) {
            const urlOrId = args;
            if (!urlOrId) {
                await message.reply('Masukkan URL atau ID quiz.\nContoh: -fetch-quiz https://quizizz.com/join/quiz/[ID]/start');
                return;
            }

            const chat = await message.getChat();
            await chat.sendStateTyping();

            try {
                const quizId = extractQuizId(urlOrId);
                const quizInfo = await getQuizData(quizId);
                const response = formatQuizResponse(quizInfo);
                await message.reply(response);
            } catch (error) {
                console.error('Quiz fetch error:', error);
                await message.reply('Gagal mengambil data quiz. Pastikan URL/ID valid dan quiz bisa diakses.');
            }

            await chat.clearState();
            return;
        }

        // Handle Sticker/AI Commands
        let targetMessage = message;
        let options = {};

        console.log('Received message:', {
            type: message.type,
            body: message.body,
            hasMedia: message.hasMedia
        });

        if (message.hasQuotedMsg) {
            targetMessage = await message.getQuotedMessage();
            console.log('Quoted message:', {
                type: targetMessage.type,
                hasMedia: targetMessage.hasMedia
            });
        }

        switch (command) {
            case STICKER_COMMANDS.STICKER_NO_BG:
                options.removeBackground = true;
                break;
            case STICKER_COMMANDS.STICKER_CROP:
                options.crop = true;
                break;
            case STICKER_COMMANDS.STICKER_CIRCLE:
                options.circle = true;
                break;
        }

        if (command === STICKER_COMMANDS.HELP) {
            const helpMessage = `FEY BOT — Bantuan

1) Sticker Maker (gambar)
- !sticker    Buat sticker standar
- !scrop      Crop otomatis
- !scircle    Sticker bulat
- !snobg      Hapus background (lebih lama)

2) Sticker Maker (video/gif)
- !sgif       Sticker bergerak (maks. 8 detik)

3) AI Assistant
- /fey <pertanyaan>
- /icibos <pertanyaan>

4) Khodam (hiburan)
- -summon-khodam <nama>
- -help-khodam

5) Wayground: Formerly Quizizz Cheat(We Hack Deadline😎)
- #fetch-quiz <URL/ID>
- #help-quiz

Cara pakai:
- Kirim media + caption command, atau reply media lalu ketik command.

Contoh:
- Kirim foto + caption: !sticker
- Reply video + ketik: !sgif
- Tanya AI: /fey jelaskan async/await

Catatan:
- Proses sticker/AI bisa memerlukan beberapa detik.
- Khodam bersifat acak, hanya untuk hiburan.

🧙‍♂️Created by Fey Mickala🧙‍♂️
`;

            await message.reply(helpMessage);
            return;
        }

        // If user types sticker commands without replying/sending media
        if (Object.values(STICKER_COMMANDS).includes(command) && !message.hasMedia && !message.hasQuotedMsg && command !== STICKER_COMMANDS.HELP) {
            await message.reply('Perintah ini membutuhkan media. Kirim atau reply gambar/video lalu ketik command-nya (mis. !sticker / !sgif). Ketik !help untuk bantuan.');
            return;
        }

        if ((targetMessage.type === 'image' || targetMessage.type === 'video') &&
            (command === STICKER_COMMANDS.STICKER || command === STICKER_COMMANDS.GIF_STICKER ||
                Object.values(STICKER_COMMANDS).includes(command))) {

            console.log('Processing media type:', targetMessage.type);
            console.log('Command:', command);

            const chat = await message.getChat();
            await chat.sendStateTyping();

            console.log('Downloading media...');
            const media = await targetMessage.downloadMedia();

            console.log('Media downloaded:', {
                hasData: !!media?.data,
                mimeType: media?.mimetype,
                filename: media?.filename
            });

            if (!media) {
                throw new Error('Failed to download media');
            }

            let processedMedia;
            if (targetMessage.type === 'image') {
                processedMedia = await processImage(media, options);
            } else if (targetMessage.type === 'video' || targetMessage.type === 'gif') {
                if (command === STICKER_COMMANDS.GIF_STICKER) {
                    try {
                        console.log('Starting video processing...');
                        processedMedia = await processVideoOrGif(media, targetMessage.type === 'gif');
                    } catch (videoError) {
                        console.error('Video processing error:', videoError);
                        throw new Error(`Video processing failed: ${videoError.message}`);
                    }
                } else {
                    await message.reply('Gunakan command !sgif untuk membuat sticker dari video/gif ya!');
                    return;
                }
            }

            if (processedMedia) {
                await message.reply(processedMedia, message.from, {
                    sendMediaAsSticker: true,
                    stickerName: 'Fey-bot',
                    stickerAuthor: 'Fey',
                });
            }

            await chat.clearState();
        }

    } catch (error) { // Pindahkan catch ke sini
        console.error('Detailed Error:', error);
        let errorMessage = 'Maaf, terjadi error di bot. Coba lagi ya.';

        if (error.message.includes('size')) {
            errorMessage = 'File terlalu besar. Maksimal 16MB untuk gambar dan 2MB untuk video ya.';
        } else if (error.message.includes('format')) {
            errorMessage = 'Format file ga didukung. Gunakan gambar (jpg/png) atau video pendek.';
        } else if (error.message.includes('media')) {
            errorMessage = 'Gagal mengunduh media. Pastikan file ga rusak & coba lagi ya 😉.';
        }

        await message.reply(errorMessage);
    }
});

// Generate and show QR code
client.on('qr', (qr) => {
    qrcodeTerminal.generate(qr, {
        small: true
    });
    console.log('QR Code generated. Please scan with WhatsApp.');
});

client.on('ready', () => {
    console.log('Fey-bot is ready. Type !help in WhatsApp.');
    console.log('Available commands:');
    console.log('Sticker Commands:');
    Object.entries(STICKER_COMMANDS).forEach(([key, value]) => {
        console.log(`${value}: ${key}`);
    });
    console.log('\nKhodam Commands:');
    Object.entries(KHODAM_COMMANDS).forEach(([key, value]) => {
        console.log(`${value}: ${key}`);
    });
    console.log('\nAI Tags:', AI_TAGS.join(', '));
    console.log('\nQuizizz Commands:');
    Object.entries(QUIZIZZ_COMMANDS).forEach(([key, value]) => {
        console.log(`${value}: ${key}`);
    });
});

// Handle errors
client.on('error', (error) => {
    console.error('WhatsApp Client Error:', error);
});

// Initialize client
client.initialize();

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('Shutting down...');
    // Cleanup temp directory
    fs.readdir(tempDir, (err, files) => {
        if (err) throw err;
        for (const file of files) {
            fs.unlink(join(tempDir, file), err => {
                if (err) throw err;
            });
        }
    });
    await client.destroy();
    process.exit(0);
});