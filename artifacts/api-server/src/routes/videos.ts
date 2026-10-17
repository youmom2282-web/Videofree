import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { VideoSplitJob } from "@workspace/api-zod";
import {
  CreateVideoSplitJobResponse,
  GetVideoSplitJobResponse,
} from "@workspace/api-zod";
import { ZipArchive } from "archiver";
import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import { logger } from "../lib/logger";

const router: IRouter = Router();
const maxUploadBytes = 2 * 1024 * 1024 * 1024;
const maxVideoSeconds = 3 * 60 * 60;
const jobRetentionMs = 24 * 60 * 60 * 1000;
const uploadDirectory = join(tmpdir(), "clip-cutter-uploads");

type VideoJobRecord = {
  value: VideoSplitJob;
  directory: string;
  clipsDirectory: string;
  archivePath: string;
};

const jobs = new Map<string, VideoJobRecord>();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_request, _file, callback) => {
      void mkdir(uploadDirectory, { recursive: true }).then(
        () => callback(null, uploadDirectory),
        (error: NodeJS.ErrnoException) => callback(error, uploadDirectory),
      );
    },
    filename: (_request, _file, callback) => {
      callback(null, `${randomUUID()}.upload`);
    },
  }),
  limits: { fileSize: maxUploadBytes, files: 1 },
});

router.post("/videos/jobs", (req: Request, res: Response): void => {
  upload.single("file")(req, res, (uploadError?: unknown) => {
    if (uploadError) {
      if (uploadError instanceof multer.MulterError) {
        const status = uploadError.code === "LIMIT_FILE_SIZE" ? 413 : 400;
        res.status(status).json({
          error:
            status === 413
              ? "Видео больше 2 ГБ. Выберите файл меньшего размера."
              : "Не удалось принять видео. Проверьте файл и попробуйте ещё раз.",
        });
        return;
      }

      req.log.error({ err: uploadError }, "Video upload failed");
      res.status(500).json({ error: "Не удалось загрузить видео." });
      return;
    }

    void createJob(req, res);
  });
});

router.get("/videos/jobs/:jobId", (req: Request, res: Response): void => {
  const jobId = getRouteParam(req.params.jobId);
  const job = jobId ? jobs.get(jobId) : undefined;

  if (!job) {
    res.status(404).json({ error: "Задача не найдена." });
    return;
  }

  res.json(GetVideoSplitJobResponse.parse(job.value));
});

router.get(
  "/videos/jobs/:jobId/download",
  (req: Request, res: Response): void => {
    const jobId = getRouteParam(req.params.jobId);
    const job = jobId ? jobs.get(jobId) : undefined;

    if (!job) {
      res.status(404).json({ error: "Задача не найдена." });
      return;
    }

    if (job.value.status !== "completed") {
      res.status(409).json({ error: "Нарезка ещё не завершена." });
      return;
    }

    const baseName =
      basename(job.value.fileName, extname(job.value.fileName))
        .replace(/[^\p{L}\p{N}_-]+/gu, "-")
        .replace(/^-+|-+$/g, "") || "video";
    res.download(job.archivePath, `${baseName}-clips.zip`, (error?: Error) => {
      if (!error) return;
      req.log.error({ err: error, jobId }, "Could not download clips archive");
      if (!res.headersSent) {
        res.status(500).json({ error: "Не удалось скачать архив." });
      }
    });
  },
);

async function createJob(req: Request, res: Response): Promise<void> {
  const uploadedFile = req.file;
  if (!uploadedFile) {
    res.status(400).json({ error: "Сначала выберите видео." });
    return;
  }

  const segmentSeconds = Number(req.body.segmentSeconds);
  if (
    !Number.isInteger(segmentSeconds) ||
    segmentSeconds < 15 ||
    segmentSeconds > 1800
  ) {
    await rm(uploadedFile.path, { force: true });
    res.status(400).json({ error: "Укажите длину клипа от 15 секунд до 30 минут." });
    return;
  }

  let durationSeconds: number;
  try {
    durationSeconds = await probeDuration(uploadedFile.path);
  } catch (error) {
    await rm(uploadedFile.path, { force: true });
    req.log.warn(
      { err: error, fileName: uploadedFile.originalname },
      "Unsupported video file",
    );
    res.status(400).json({
      error: "Не удалось прочитать видео. Попробуйте файл в формате MP4 или MOV.",
    });
    return;
  }

  if (durationSeconds > maxVideoSeconds) {
    await rm(uploadedFile.path, { force: true });
    res.status(400).json({ error: "Максимальная длительность видео — 3 часа." });
    return;
  }

  const id = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), `clip-cutter-${id}-`));
  const clipsDirectory = join(directory, "clips");
  const archivePath = join(directory, "clips.zip");
  await mkdir(clipsDirectory, { recursive: true });
  const sourcePath = join(directory, `source${extname(uploadedFile.originalname) || ".video"}`);
  await rename(uploadedFile.path, sourcePath);

  const value: VideoSplitJob = {
    id,
    fileName: basename(uploadedFile.originalname) || "video",
    durationSeconds,
    segmentSeconds,
    clipCount: Math.ceil(durationSeconds / segmentSeconds),
    status: "queued",
    progress: 0,
    error: null,
    createdAt: new Date(),
  };
  jobs.set(id, { value, directory, clipsDirectory, archivePath });

  const response = CreateVideoSplitJobResponse.parse(value);
  res.status(202).json(response);
  setTimeout(() => {
    void processJob(id, sourcePath);
  }, 0).unref();

  setTimeout(() => {
    const record = jobs.get(id);
    jobs.delete(id);
    if (record) {
      void rm(record.directory, { recursive: true, force: true }).catch((error: unknown) => {
        logger.warn({ err: error, jobId: id }, "Could not clean up video job");
      });
    }
  }, jobRetentionMs).unref();
}

async function probeDuration(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    let output = "";
    let errorOutput = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errorOutput += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const duration = Number.parseFloat(output.trim());
      if (code !== 0 || !Number.isFinite(duration) || duration <= 0) {
        reject(new Error(errorOutput.trim() || "Could not read video duration"));
        return;
      }
      resolve(duration);
    });
  });
}

async function processJob(jobId: string, sourcePath: string): Promise<void> {
  const record = jobs.get(jobId);
  if (!record) return;

  record.value.status = "processing";
  record.value.progress = 1;

  const outputPattern = join(record.clipsDirectory, "clip-%03d.mp4");
  const keyFrameExpression = `expr:gte(t,n_forced*${record.value.segmentSeconds})`;
  const child = spawn("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-progress",
    "pipe:1",
    "-i",
    sourcePath,
    "-map",
    "0:v:0",
    "-map",
    "0:a?",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-force_key_frames",
    keyFrameExpression,
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-f",
    "segment",
    "-segment_time",
    String(record.value.segmentSeconds),
    "-segment_format",
    "mp4",
    "-reset_timestamps",
    "1",
    outputPattern,
  ]);

  let progressBuffer = "";
  let errorOutput = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    progressBuffer += chunk;
    const lines = progressBuffer.split(/\r?\n/);
    progressBuffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("out_time_us=")) continue;
      const elapsedMicroseconds = Number(line.slice("out_time_us=".length));
      if (!Number.isFinite(elapsedMicroseconds)) continue;
      const elapsedSeconds = elapsedMicroseconds / 1_000_000;
      record.value.progress = Math.min(
        95,
        Math.max(
          1,
          Math.floor((elapsedSeconds / record.value.durationSeconds) * 95),
        ),
      );
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    errorOutput = `${errorOutput}${chunk}`.slice(-4000);
  });
  child.on("error", (error: Error) => {
    failJob(record, error);
  });
  child.on("close", async (code) => {
    if (code !== 0) {
      failJob(record, new Error(errorOutput.trim() || `ffmpeg exited with ${code}`));
      return;
    }

    try {
      const clips = (await readdir(record.clipsDirectory))
        .filter((fileName) => fileName.endsWith(".mp4"))
        .sort((left, right) => left.localeCompare(right));
      if (clips.length === 0) {
        throw new Error("No clips were generated");
      }
      record.value.clipCount = clips.length;
      record.value.progress = 96;
      await createClipsArchive(record);
      record.value.status = "completed";
      record.value.progress = 100;
      logger.info({ jobId, clipCount: clips.length }, "Video clips ready");
    } catch (error) {
      failJob(record, error);
    }
  });
}

async function createClipsArchive(record: VideoJobRecord): Promise<void> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const output = createWriteStream(record.archivePath);
  const outputFinished = new Promise<void>((resolve, reject) => {
    output.once("close", resolve);
    output.once("error", reject);
    archive.once("error", reject);
  });

  archive.on("progress", ({ fs }) => {
    if (fs.totalBytes <= 0) return;
    record.value.progress = Math.min(
      99,
      96 + Math.floor((fs.processedBytes / fs.totalBytes) * 3),
    );
  });
  archive.pipe(output);
  archive.directory(record.clipsDirectory, false);
  await Promise.all([archive.finalize(), outputFinished]);
}

function failJob(record: VideoJobRecord, error: unknown): void {
  record.value.status = "failed";
  record.value.progress = 0;
  record.value.error =
    "Не удалось обработать видео. Проверьте файл и попробуйте ещё раз.";
  logger.error({ err: error, jobId: record.value.id }, "Video processing failed");
}

function getRouteParam(param: string | string[] | undefined): string | undefined {
  return Array.isArray(param) ? param[0] : param;
}

export default router;
