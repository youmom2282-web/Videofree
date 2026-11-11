import { spawn } from "node:child_process";

export type VideoMetadata = {
  durationSeconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
};

type FfprobeOutput = {
  format?: { duration?: string };
  streams?: Array<{
    codec_type?: string;
    width?: number;
    height?: number;
  }>;
};

export async function probeVideo(filePath: string): Promise<VideoMetadata> {
  const output = await runCommand("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=codec_type,width,height",
    "-of",
    "json",
    filePath,
  ]);

  let probe: FfprobeOutput;
  try {
    probe = JSON.parse(output) as FfprobeOutput;
  } catch {
    throw new Error("Could not read video metadata");
  }

  const streams = probe.streams ?? [];
  const videoStream = streams.find((stream) => stream.codec_type === "video");
  const durationSeconds = Number.parseFloat(probe.format?.duration ?? "");
  const width = Number(videoStream?.width);
  const height = Number(videoStream?.height);

  if (
    !videoStream ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error("Unsupported or invalid video file");
  }

  return {
    durationSeconds,
    width,
    height,
    hasAudio: streams.some((stream) => stream.codec_type === "audio"),
  };
}

export async function splitVideoIntoSegments(options: {
  sourcePath: string;
  outputPattern: string;
  segmentSeconds: number;
  durationSeconds: number;
  onProgress: (elapsedSeconds: number) => void;
}): Promise<void> {
  const keyFrameExpression = `expr:gte(t,n_forced*${options.segmentSeconds})`;
  await runFfmpeg(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-progress",
      "pipe:1",
      "-i",
      options.sourcePath,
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
      String(options.segmentSeconds),
      "-segment_time_delta",
      "0.1",
      "-segment_format",
      "mp4",
      "-reset_timestamps",
      "1",
      options.outputPattern,
    ],
    options.onProgress,
  );
}

export async function addBannerToSegment(options: {
  sourcePath: string;
  bannerPath: string;
  outputPath: string;
  bannerDurationSeconds: number;
  sourceHasAudio: boolean;
  bannerHasAudio: boolean;
  onProgress: (elapsedSeconds: number) => void;
}): Promise<void> {
  const source = await probeVideo(options.sourcePath);
  const midpoint = source.durationSeconds / 2;
  const bannerDuration = options.bannerDurationSeconds;
  const freezeFrameIndex = Math.max(0, Math.floor(midpoint * 30));
  const freezeFrameCount = Math.max(1, Math.ceil(bannerDuration * 30));
  const overlayWidth = evenDimension(
    Math.min(640, Math.max(2, Math.round(source.width * 0.36))),
  );
  const overlayHeight = evenDimension(
    Math.min(360, Math.max(2, Math.round(source.height * 0.36))),
  );

  const filters = [
    "[0:v:0]split=3[vbeforein][vfreezein][vafterin]",
    `[vbeforein]trim=start=0:end=${ffmpegNumber(midpoint)},setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1[vbefore]`,
    `[vfreezein]setpts=PTS-STARTPTS,fps=30,select='eq(n,${freezeFrameIndex})',loop=loop=${freezeFrameCount - 1}:size=1:start=0,setpts=N/(30*TB),trim=duration=${ffmpegNumber(bannerDuration)},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1[vfreeze]`,
    `[1:v:0]trim=duration=${ffmpegNumber(bannerDuration)},setpts=PTS-STARTPTS,fps=30,scale=${overlayWidth}:${overlayHeight}:force_original_aspect_ratio=decrease,format=rgba,pad=${overlayWidth}:${overlayHeight}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1[banner]`,
    "[vfreeze][banner]overlay=x='max(0,main_w-overlay_w-24)':y='max(0,main_h-overlay_h-24)':eof_action=pass:shortest=1,format=yuv420p,setsar=1[vmiddle]",
    `[vafterin]trim=start=${ffmpegNumber(midpoint)}:end=${ffmpegNumber(source.durationSeconds)},setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1[vafter]`,
  ];

  if (options.sourceHasAudio) {
    filters.push(
      "[0:a:0]asplit=2[abeforein][aafterin]",
      `[abeforein]atrim=start=0:end=${ffmpegNumber(midpoint)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${ffmpegNumber(midpoint)}[abefore]`,
      `[aafterin]atrim=start=${ffmpegNumber(midpoint)}:end=${ffmpegNumber(source.durationSeconds)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${ffmpegNumber(source.durationSeconds - midpoint)}[aafter]`,
    );
  } else {
    filters.push(
      `anullsrc=r=48000:cl=stereo,atrim=duration=${ffmpegNumber(midpoint)},asetpts=PTS-STARTPTS[abefore]`,
      `anullsrc=r=48000:cl=stereo,atrim=duration=${ffmpegNumber(source.durationSeconds - midpoint)},asetpts=PTS-STARTPTS[aafter]`,
    );
  }

  if (options.bannerHasAudio) {
    filters.push(
      `[1:a:0]atrim=duration=${ffmpegNumber(bannerDuration)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${ffmpegNumber(bannerDuration)}[abanner]`,
    );
  } else {
    filters.push(
      `anullsrc=r=48000:cl=stereo,atrim=duration=${ffmpegNumber(bannerDuration)},asetpts=PTS-STARTPTS[abanner]`,
    );
  }

  filters.push(
    "[vbefore][abefore][vmiddle][abanner][vafter][aafter]concat=n=3:v=1:a=1[vout][aout]",
  );

  await runFfmpeg(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-progress",
      "pipe:1",
      "-i",
      options.sourcePath,
      "-i",
      options.bannerPath,
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[vout]",
      "-map",
      "[aout]",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-movflags",
      "+faststart",
      options.outputPath,
    ],
    options.onProgress,
  );
}

function ffmpegNumber(value: number): string {
  return Math.max(0, value).toFixed(6);
}

function evenDimension(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

function runCommand(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let output = "";
    let errorOutput = "";
    let settled = false;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output = `${output}${chunk}`.slice(-100_000);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errorOutput = `${errorOutput}${chunk}`.slice(-4_000);
    });
    child.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(errorOutput.trim() || `${command} exited with ${code}`));
      }
    });
  });
}

function runFfmpeg(
  args: string[],
  onProgress: (elapsedSeconds: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args);
    let progressBuffer = "";
    let errorOutput = "";
    let settled = false;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      progressBuffer += chunk;
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("out_time_us=")) continue;
        const elapsedSeconds =
          Number(line.slice("out_time_us=".length)) / 1_000_000;
        if (Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0) {
          onProgress(elapsedSeconds);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errorOutput = `${errorOutput}${chunk}`.slice(-4_000);
    });
    child.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(errorOutput.trim() || `ffmpeg exited with ${code}`));
      }
    });
  });
}
