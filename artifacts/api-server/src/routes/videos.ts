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
import {
  addBannerToSegment,
  probeVideo,
  splitVideoIntoSegments,
  type VideoMetadata,
} from "../lib/video-processing";
import { logger } from "../lib/logger";

const router: IRouter = Router();
const maxUploadBytes = 2 * 1024 * 1024 * 1024;
const maxVideoSeconds = 3 * 60 * 60;
const maxBannerSeconds = 60;
const jobRetentionMs = 24 * 60 * 60 * 1000;
const uploadDirectory = join(tmpdir(), "clip-cutter-uploads");

type VideoJobRecord = {
  value: VideoSplitJob;
  directory: string;
  segmentsDirectory: string;
  clipsDirectory: string;
  archivePath: string;
  sourcePath: string;
  bannerPath: string | null;
  sourceHasAudio: boolean;
  bannerHasAudio: boolean;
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
  limits: { fileSize: maxUploadBytes, files: 2, fields: 1 },
});

router.post("/videos/jobs", (req: Request, res: Response): void => {
  upload.fields([
    { name: "file", maxCount: 1 },
    { name: "bannerFile", maxCount: 1 },
  ])(req, res, (uploadError?: unknown) => {
    if (uploadError) {
      void cleanupUploadedFiles(req).catch((error: unknown) => {
        req.log.warn({ err: error }, "Could not remove rejected video uploads");
      });
      if (uploadError instanceof multer.MulterError) {
        const status = uploadError.code === "LIMIT_FILE_SIZE" ? 413 : 400;
        res.status(status).json({
          error:
            status === 413
              ? "Видео или баннер больше 2 ГБ. Выберите файл меньшего размера."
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
  const uploadedFile = getUploadedFile(req, "file");
  const uploadedBanner = getUploadedFile(req, "bannerFile");
  if (!uploadedFile) {
    await cleanupUploadedFiles(req);
    res.status(400).json({ error: "Сначала выберите видео." });
    return;
  }

  const segmentSeconds = Number(req.body.segmentSeconds);
  if (
    !Number.isInteger(segmentSeconds) ||
    segmentSeconds < 15 ||
    segmentSeconds > 1800
  ) {
    await cleanupUploadedFiles(req);
    res.status(400).json({ error: "Укажите длину клипа от 15 секунд до 30 минут." });
    return;
  }

  let sourceMetadata: VideoMetadata;
  let bannerMetadata: VideoMetadata | null = null;
  try {
    sourceMetadata = await probeVideo(uploadedFile.path);
    if (uploadedBanner) {
      bannerMetadata = await probeVideo(uploadedBanner.path);
    }
  } catch (error) {
    await cleanupUploadedFiles(req);
    req.log.warn(
      {
        err: error,
        fileName: uploadedFile.originalname,
        bannerFileName: uploadedBanner?.originalname,
      },
      "Unsupported source or banner video",
    );
    res.status(400).json({
      error: "Не удалось прочитать видео или баннер. Попробуйте файл в формате MP4 или MOV.",
    });
    return;
  }

  if (sourceMetadata.durationSeconds > maxVideoSeconds) {
    await cleanupUploadedFiles(req);
    res.status(400).json({ error: "Максимальная длительность видео — 3 часа." });
    return;
  }

  const id = randomUUID();
  if (
    bannerMetadata &&
    (bannerMetadata.durationSeconds > maxBannerSeconds ||
      bannerMetadata.durationSeconds > segmentSeconds + 0.1)
  ) {
    await cleanupUploadedFiles(req);
    res.status(400).json({
      error: `Баннер должен быть не длиннее ${Math.min(maxBannerSeconds, segmentSeconds)} секунд.`,
    });
    return;
  }

  let directory = "";
  let sourcePath = "";
  let bannerPath: string | null = null;
  let segmentsDirectory = "";
  let clipsDirectory = "";
  let archivePath = "";
  try {
    directory = await mkdtemp(join(tmpdir(), `clip-cutter-${id}-`));
    segmentsDirectory = join(directory, "segments");
    clipsDirectory = join(directory, "clips");
    archivePath = join(directory, "clips.zip");
    await Promise.all([
      mkdir(segmentsDirectory, { recursive: true }),
      mkdir(clipsDirectory, { recursive: true }),
    ]);
    sourcePath = join(directory, `source${extname(uploadedFile.originalname) || ".video"}`);
    await rename(uploadedFile.path, sourcePath);
    if (uploadedBanner) {
      bannerPath = join(directory, `banner${extname(uploadedBanner.originalname) || ".video"}`);
      await rename(uploadedBanner.path, bannerPath);
    }
  } catch (error) {
    await cleanupUploadedFiles(req);
    if (directory) await rm(directory, { recursive: true, force: true });
    req.log.error({ err: error, jobId: id }, "Could not prepare video job");
    res.status(500).json({ error: "Не удалось подготовить видео для обработки." });
    return;
  }

  const value: VideoSplitJob = {
    id,
    fileName: basename(uploadedFile.originalname) || "video",
    durationSeconds: sourceMetadata.durationSeconds,
    segmentSeconds,
    bannerDurationSeconds: bannerMetadata?.durationSeconds ?? null,
    clipCount: Math.ceil(sourceMetadata.durationSeconds / segmentSeconds),
    status: "queued",
    progress: 0,
    error: null,
    createdAt: new Date(),
  };
  jobs.set(id, {
    value,
    directory,
    segmentsDirectory,
    clipsDirectory,
    archivePath,
    sourcePath,
    bannerPath,
    sourceHasAudio: sourceMetadata.hasAudio,
    bannerHasAudio: bannerMetadata?.hasAudio ?? false,
  });

  const response = CreateVideoSplitJobResponse.parse(value);
  res.status(202).json(response);
  setTimeout(() => {
    void processJob(id);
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

async function processJob(jobId: string): Promise<void> {
  const record = jobs.get(jobId);
  if (!record) return;

  record.value.status = "processing";
  record.value.progress = 1;

  const hasBanner = Boolean(record.bannerPath);
  const outputDirectory = hasBanner
    ? record.segmentsDirectory
    : record.clipsDirectory;
  const outputPrefix = hasBanner ? "segment" : "clip";
  const outputPattern = join(outputDirectory, `${outputPrefix}-%03d.mp4`);

  try {
    await splitVideoIntoSegments({
      sourcePath: record.sourcePath,
      outputPattern,
      segmentSeconds: record.value.segmentSeconds,
      durationSeconds: record.value.durationSeconds,
      onProgress: (elapsedSeconds) => {
        const progressLimit = hasBanner ? 55 : 95;
        record.value.progress = Math.min(
          progressLimit,
          Math.max(
            1,
            1 +
              Math.floor(
                (elapsedSeconds / record.value.durationSeconds) *
                  (progressLimit - 1),
              ),
          ),
        );
      },
    });

    if (record.bannerPath && record.value.bannerDurationSeconds) {
      const segments = (await readdir(record.segmentsDirectory))
        .filter((fileName) => fileName.endsWith(".mp4"))
        .sort((left, right) => left.localeCompare(right));
      if (segments.length === 0) {
        throw new Error("No source segments were generated");
      }

      for (let index = 0; index < segments.length; index += 1) {
        const segmentPath = join(record.segmentsDirectory, segments[index]);
        const outputPath = join(
          record.clipsDirectory,
          `clip-${String(index + 1).padStart(3, "0")}.mp4`,
        );
        const sourceSegmentSeconds = Math.min(
          record.value.segmentSeconds,
          Math.max(
            0.001,
            record.value.durationSeconds -
              index * record.value.segmentSeconds,
          ),
        );
        const outputSegmentSeconds =
          sourceSegmentSeconds + record.value.bannerDurationSeconds;

        await addBannerToSegment({
          sourcePath: segmentPath,
          bannerPath: record.bannerPath,
          outputPath,
          bannerDurationSeconds: record.value.bannerDurationSeconds,
          sourceHasAudio: record.sourceHasAudio,
          bannerHasAudio: record.bannerHasAudio,
          onProgress: (elapsedSeconds) => {
            const clipProgress = Math.min(
              1,
              Math.max(0, elapsedSeconds / outputSegmentSeconds),
            );
            record.value.progress = Math.min(
              95,
              55 +
                Math.floor(
                  ((index + clipProgress) / segments.length) * 40,
                ),
            );
          },
        });
      }

      await rm(record.segmentsDirectory, { recursive: true, force: true });
    }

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
    logger.info(
      { jobId, clipCount: clips.length, hasBanner },
      "Video clips ready",
    );
  } catch (error) {
    failJob(record, error);
  }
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

function getUploadedFiles(request: Request) {
  const files = request.files;
  if (!files) return [];
  return Array.isArray(files) ? files : Object.values(files).flat();
}

function getUploadedFile(request: Request, fieldName: string) {
  return getUploadedFiles(request).find((file) => file.fieldname === fieldName);
}

async function cleanupUploadedFiles(request: Request): Promise<void> {
  await Promise.all(
    getUploadedFiles(request).map((file) => rm(file.path, { force: true })),
  );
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
