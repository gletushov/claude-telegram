import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Blob } from "node:buffer";
import type { BotModule } from "./modules.js";

const SUPPORTED_PROVIDERS = ["openai", "groq", "zai", "custom"] as const;

type VoiceProvider = (typeof SUPPORTED_PROVIDERS)[number];

export interface VoiceModuleOptions {
  provider?: VoiceProvider;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  language?: string;
  autoSendToClaude?: boolean;
  showProgress?: boolean;
  maxDuration?: number;
}

async function downloadTelegramFile(botApi: {
  token: string;
  getFile(fileId: string): Promise<{ file_path?: string }>;
}, fileId: string): Promise<ArrayBuffer> {
  const fileResponse = await botApi.getFile(fileId);
  if (!fileResponse.file_path) {
    throw new Error("Telegram did not return file_path");
  }

  const fileUrl = `https://api.telegram.org/file/bot${botApi.token}/${fileResponse.file_path}`;
  const response = await fetch(fileUrl);
  if (!response.ok) {
    throw new Error(
      `Failed to download file: ${response.status} ${response.statusText}`
    );
  }

  return response.arrayBuffer();
}

async function transcribe(options: {
  filePath: string;
  provider: VoiceProvider;
  apiKey: string;
  model: string;
  baseUrl: string;
  language?: string;
  mimeType: string;
  fileName: string;
}): Promise<{ text?: string }> {
  const formData = new FormData();
  const fileBuffer = await readFile(options.filePath);
  const blob = new Blob([fileBuffer], { type: options.mimeType });

  formData.append("file", blob, options.fileName);
  formData.append("model", options.model);
  if (options.language) {
    formData.append("language", options.language);
  }

  let url: string;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
  };

  switch (options.provider) {
    case "openai":
    case "custom":
      url = `${options.baseUrl}/audio/transcriptions`;
      break;
    case "groq":
      url = "https://api.groq.com/openai/v1/audio/transcriptions";
      break;
    case "zai":
      url = `${options.baseUrl}/v1/audio/transcriptions`;
      break;
    default:
      throw new Error(`Unsupported provider: ${options.provider}`);
  }

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Whisper API error: ${response.status} ${errorText}`);
  }

  return (await response.json()) as { text?: string };
}

export default function createVoiceModule(
  options: VoiceModuleOptions = {}
): BotModule {
  const {
    provider = "openai",
    apiKey,
    model = "whisper-1",
    baseUrl = "https://api.openai.com/v1",
    language,
    autoSendToClaude = true,
    showProgress = true,
    maxDuration = 300,
  } = options;

  if (!apiKey) {
    throw new Error("voice module: apiKey is required");
  }

  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw new Error(
      `voice module: unsupported provider "${provider}". Use: ${SUPPORTED_PROVIDERS.join(", ")}`
    );
  }

  let tempDir: string | null = null;

  return {
    name: "voice",

    async init() {
      tempDir = await mkdtemp(join(tmpdir(), "claude-telegram-voice-"));
      console.log(
        `[claude-telegram:voice] Module initialized, temp dir: ${tempDir}`
      );
    },

    async dispose() {
      if (!tempDir) return;

      try {
        await rm(tempDir, { recursive: true, force: true });
        console.log(
          `[claude-telegram:voice] Cleaned up temp dir: ${tempDir}`
        );
      } catch (err) {
        console.error("[claude-telegram:voice] Failed to clean up temp dir:", err);
      }
    },

    register({ bot, dispatchToClaude }) {
      bot.on("message:voice", async (ctx) => {
        const chatId = ctx.chat?.id;
        const voice = ctx.message.voice;

        if (!chatId || !voice || !tempDir) return;
        if (voice.duration > maxDuration) {
          await ctx.reply(
            `⚠️ Voice message too long (${voice.duration}s). Maximum: ${maxDuration}s.`
          );
          return;
        }

        let statusMsg: { message_id: number } | undefined;
        let tempPath: string | null = null;

        try {
          if (showProgress) {
            statusMsg = await ctx.reply("🎤 Transcribing voice message...");
          }

          const audioBuffer = await downloadTelegramFile(bot.api, voice.file_id);
          tempPath = join(tempDir, `voice-${randomUUID()}.ogg`);
          await writeFile(tempPath, Buffer.from(audioBuffer));

          const result = await transcribe({
            filePath: tempPath,
            provider,
            apiKey,
            model,
            baseUrl,
            language,
            mimeType: "audio/ogg",
            fileName: "audio.ogg",
          });

          await unlink(tempPath).catch(() => {});
          tempPath = null;

          const text = result.text?.trim();
          if (!text) {
            if (statusMsg) {
              await ctx.api.deleteMessage(chatId, statusMsg.message_id);
            }
            await ctx.reply(
              "⚠️ Could not transcribe audio. Please try again or send text instead."
            );
            return;
          }

          if (statusMsg) {
            await ctx.api.deleteMessage(chatId, statusMsg.message_id);
          }

          await ctx.reply(`📝 Transcription:\n\n${text}`);

          if (autoSendToClaude) {
            await dispatchToClaude(
              ctx,
              `The user sent a voice message. Transcription:\n\n"${text}"\n\nPlease respond appropriately.`
            );
          }
        } catch (err) {
          if (tempPath) {
            await unlink(tempPath).catch(() => {});
          }
          if (statusMsg) {
            await ctx.api
              .deleteMessage(chatId, statusMsg.message_id)
              .catch(() => {});
          }

          const errorMsg = err instanceof Error ? err.message : String(err);
          console.error("[claude-telegram:voice] Error:", err);
          await ctx.reply(`❌ Transcription failed: ${errorMsg}`);
        }
      });

      bot.on("message:video_note", async (ctx) => {
        const chatId = ctx.chat?.id;
        const videoNote = ctx.message.video_note;

        if (!chatId || !videoNote || !tempDir) return;
        if (videoNote.duration > maxDuration) {
          await ctx.reply(
            `⚠️ Video note too long (${videoNote.duration}s). Maximum: ${maxDuration}s.`
          );
          return;
        }

        let statusMsg: { message_id: number } | undefined;
        let tempPath: string | null = null;

        try {
          if (showProgress) {
            statusMsg = await ctx.reply("🎤 Transcribing video note...");
          }

          const videoBuffer = await downloadTelegramFile(bot.api, videoNote.file_id);
          tempPath = join(tempDir, `video-${randomUUID()}.mp4`);
          await writeFile(tempPath, Buffer.from(videoBuffer));

          const result = await transcribe({
            filePath: tempPath,
            provider,
            apiKey,
            model,
            baseUrl,
            language,
            mimeType: "video/mp4",
            fileName: "video.mp4",
          });

          await unlink(tempPath).catch(() => {});
          tempPath = null;

          const text = result.text?.trim();
          if (!text) {
            if (statusMsg) {
              await ctx.api.deleteMessage(chatId, statusMsg.message_id);
            }
            await ctx.reply("⚠️ Could not transcribe video. Please try again.");
            return;
          }

          if (statusMsg) {
            await ctx.api.deleteMessage(chatId, statusMsg.message_id);
          }

          await ctx.reply(`📝 Transcription:\n\n${text}`);

          if (autoSendToClaude) {
            await dispatchToClaude(
              ctx,
              `The user sent a video note. Transcription:\n\n"${text}"\n\nPlease respond appropriately.`
            );
          }
        } catch (err) {
          if (tempPath) {
            await unlink(tempPath).catch(() => {});
          }
          if (statusMsg) {
            await ctx.api
              .deleteMessage(chatId, statusMsg.message_id)
              .catch(() => {});
          }

          const errorMsg = err instanceof Error ? err.message : String(err);
          console.error("[claude-telegram:voice] Error:", err);
          await ctx.reply(`❌ Transcription failed: ${errorMsg}`);
        }
      });
    },
  };
}
