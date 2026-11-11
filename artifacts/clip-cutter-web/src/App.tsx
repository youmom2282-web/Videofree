import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import {
  AlertCircle,
  ArrowDownToLine,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Clapperboard,
  FileVideo2,
  Film,
  HardDrive,
  LoaderCircle,
  LockKeyhole,
  PictureInPicture2,
  Plus,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import brandIcon from '@/assets/images/icon.png';
import {
  getCreateVideoSplitJobUrl,
  getDownloadVideoSplitJobQueryKey,
  getDownloadVideoSplitJobUrl,
  getGetVideoSplitJobQueryKey,
  useCreateVideoSplitJob,
  useDownloadVideoSplitJob,
  useGetVideoSplitJob,
} from '@workspace/api-client-react';
import type { VideoSplitJob } from '@workspace/api-client-react';
import {
  Route,
  Switch,
  useLocation,
  Router as WouterRouter,
} from 'wouter';

const queryClient = new QueryClient();
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_BANNER_SECONDS = 60;
const PRESETS = [30, 60, 120, 300];

type UploadState = { percent: number; loaded: number; total: number };
type TransferProgress = { percent: number; loaded: number; total: number };

function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const rounded = Math.floor(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${minutes}:${String(secs).padStart(2, '0')}`;
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  return `${(bytes / 1024).toFixed(0)} КБ`;
}

function makeRequestError(xhr: XMLHttpRequest, fallback: string) {
  try {
    const body = JSON.parse(xhr.responseText) as { error?: string; message?: string };
    return body.error || body.message || fallback;
  } catch {
    return xhr.status === 413
      ? 'Видео больше 2 ГБ. Выберите файл меньшего размера.'
      : fallback;
  }
}

function uploadWithProgress(
  file: Blob,
  bannerFile: Blob | undefined,
  segmentSeconds: number,
  onProgress: (progress: UploadState) => void,
) {
  return new Promise<VideoSplitJob>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    form.append('file', file);
    if (bannerFile) form.append('bannerFile', bannerFile);
    form.append('segmentSeconds', String(segmentSeconds));
    xhr.open('POST', getCreateVideoSplitJobUrl());
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.upload.onprogress = (event) => {
      const total = event.lengthComputable ? event.total : file.size + (bannerFile?.size ?? 0);
      onProgress({
        percent: total ? Math.min(100, Math.round((event.loaded / total) * 100)) : 0,
        loaded: event.loaded,
        total,
      });
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as VideoSplitJob);
        } catch {
          reject(new Error('Сервер вернул некорректный ответ. Попробуйте ещё раз.'));
        }
      } else {
        reject(new Error(makeRequestError(xhr, 'Не удалось загрузить видео. Попробуйте ещё раз.')));
      }
    };
    xhr.onerror = () => reject(new Error('Соединение прервалось. Проверьте интернет и повторите загрузку.'));
    xhr.onabort = () => reject(new Error('Загрузка прервана.'));
    xhr.send(form);
  });
}

function downloadWithProgress(
  jobId: string,
  signal: AbortSignal | undefined,
  onProgress: (progress: TransferProgress) => void,
) {
  return new Promise<Blob>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', getDownloadVideoSplitJobUrl(jobId));
    xhr.withCredentials = true;
    xhr.responseType = 'blob';
    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    xhr.onprogress = (event) => {
      const headerLength = Number(xhr.getResponseHeader('Content-Length'));
      const total = event.lengthComputable ? event.total : headerLength;
      onProgress({
        percent: total > 0 ? Math.min(100, Math.round((event.loaded / total) * 100)) : 0,
        loaded: event.loaded,
        total: total > 0 ? total : 0,
      });
    };
    xhr.onload = () => {
      signal?.removeEventListener('abort', abort);
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response instanceof Blob) {
        const total = Number(xhr.getResponseHeader('Content-Length')) || xhr.response.size;
        onProgress({ percent: 100, loaded: xhr.response.size, total });
        resolve(xhr.response);
      } else {
        signal?.removeEventListener('abort', abort);
        const reader = new FileReader();
        reader.onload = () => {
          let message = 'Не удалось скачать архив. Попробуйте ещё раз.';
          try {
            const data = JSON.parse(String(reader.result)) as { error?: string; message?: string };
            message = data.error || data.message || message;
          } catch {
            // Keep the readable fallback when the response is not JSON.
          }
          reject(new Error(message));
        };
        reader.onerror = () => reject(new Error('Не удалось скачать архив. Попробуйте ещё раз.'));
        reader.readAsText(xhr.response);
      }
    };
    xhr.onerror = () => {
      signal?.removeEventListener('abort', abort);
      reject(new Error('Соединение прервалось во время скачивания.'));
    };
    xhr.onabort = () => {
      signal?.removeEventListener('abort', abort);
      reject(new Error('Скачивание прервано.'));
    };
    xhr.send();
  });
}

function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Brand() {
  return (
    <a href={import.meta.env.BASE_URL} className="flex w-fit items-center gap-3 rounded-xl" aria-label="Клипы из видео — главная" data-testid="link-brand">
      <img src={brandIcon} alt="" className="h-10 w-10 rounded-[13px] object-cover" />
      <span className="font-serif text-[16px] font-extrabold leading-tight tracking-[-.045em] text-[#17212e]">
        Клипы <span className="font-sans font-medium text-[#747a80]">из видео</span>
      </span>
    </a>
  );
}

function FileGlyph() {
  return (
    <div className="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#fbe4dc] text-[#c4553d]">
      <FileVideo2 size={22} strokeWidth={1.8} />
      <span className="absolute -bottom-1 -right-1 rounded-md bg-[#17212e] px-1 py-[2px] text-[7px] font-bold tracking-wide text-[#fffaf3]">MP4</span>
    </div>
  );
}

function Meter({ progress, tone = 'coral' }: { progress: number; tone?: 'coral' | 'navy' }) {
  return (
    <div className="h-[7px] overflow-hidden rounded-full bg-[#ece8e0]" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
      <div
        className={`bar-fill h-full rounded-full ${tone === 'navy' ? 'bg-[#172b49]' : 'bg-[#e86c4f]'}`}
        style={{ width: `${Math.max(0, Math.min(100, progress))}%` }}
      />
    </div>
  );
}

function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [bannerFile, setBannerFile] = useState<File | null>(null);
  const [bannerDuration, setBannerDuration] = useState(0);
  const [segmentSeconds, setSegmentSeconds] = useState(60);
  const [customSeconds, setCustomSeconds] = useState('');
  const [isCustom, setIsCustom] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadState>({ percent: 0, loaded: 0, total: 0 });
  const [downloadProgress, setDownloadProgress] = useState<TransferProgress>({ percent: 0, loaded: 0, total: 0 });
  const [jobId, setJobId] = useState('');
  const [transferError, setTransferError] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [isDownloading, setIsDownloading] = useState(false);
  const [videoDuration, setVideoDuration] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const bannerInputRef = useRef<HTMLInputElement>(null);
  const objectUrlRef = useRef('');

  const createJob = useCreateVideoSplitJob({
    mutation: {
      mutationFn: ({ data }) => uploadWithProgress(data.file, data.bannerFile, data.segmentSeconds, setUploadProgress),
    },
  });
  const statusQuery = useGetVideoSplitJob(jobId, {
    query: {
      enabled: Boolean(jobId),
      queryKey: getGetVideoSplitJobQueryKey(jobId),
      refetchInterval: (query) =>
        query.state.data?.status === 'queued' || query.state.data?.status === 'processing' ? 1500 : false,
    },
  });
  const downloadQuery = useDownloadVideoSplitJob(jobId, {
    query: {
      enabled: false,
      queryKey: getDownloadVideoSplitJobQueryKey(jobId),
      queryFn: ({ signal }) => downloadWithProgress(jobId, signal, setDownloadProgress),
    },
  });

  const job = statusQuery.data;
  const busy = createJob.isPending || Boolean(job && (job.status === 'queued' || job.status === 'processing'));
  const segmentValue = isCustom ? Number(customSeconds) : segmentSeconds;
  const segmentValid = Number.isInteger(segmentValue) && segmentValue >= 15 && segmentValue <= 1800;
  const bannerDurationLimit = Math.min(MAX_BANNER_SECONDS, segmentValue);
  const bannerDurationValid = !bannerFile || (
    bannerDuration > 0 &&
    segmentValid &&
    bannerDuration <= bannerDurationLimit + 0.1
  );
  const estimatedClips = videoDuration > 0 && segmentValid ? Math.ceil(videoDuration / segmentValue) : null;

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  const resetForAnother = useCallback(() => {
    setFile(null);
    setBannerFile(null);
    setBannerDuration(0);
    setJobId('');
    setVideoDuration(0);
    setUploadProgress({ percent: 0, loaded: 0, total: 0 });
    setDownloadProgress({ percent: 0, loaded: 0, total: 0 });
    setTransferError('');
    setDownloadError('');
    setIsDownloading(false);
    setIsCustom(false);
    setCustomSeconds('');
    setSegmentSeconds(60);
    createJob.reset();
    if (jobId) {
      queryClient.removeQueries({ queryKey: getGetVideoSplitJobQueryKey(jobId) });
      queryClient.removeQueries({ queryKey: getDownloadVideoSplitJobQueryKey(jobId) });
    }
    if (inputRef.current) inputRef.current.value = '';
    if (bannerInputRef.current) bannerInputRef.current.value = '';
  }, [createJob, jobId]);

  const selectFile = useCallback((candidate?: File) => {
    if (!candidate) return;
    setTransferError('');
    setDownloadError('');
    if (candidate.size > MAX_FILE_BYTES) {
      setFile(null);
      setTransferError('Файл больше 2 ГБ. Максимальный размер видео — 2 ГБ.');
      return;
    }
    if (!candidate.type.startsWith('video/') && !/\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(candidate.name)) {
      setFile(null);
      setTransferError('Похоже, это не видео. Выберите MP4, MOV или другой видеофайл.');
      return;
    }
    setFile(candidate);
    setJobId('');
    setUploadProgress({ percent: 0, loaded: 0, total: 0 });
    setVideoDuration(0);
    createJob.reset();
    if (jobId) queryClient.removeQueries({ queryKey: getGetVideoSplitJobQueryKey(jobId) });
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    const url = URL.createObjectURL(candidate);
    objectUrlRef.current = url;
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => {
      if (Number.isFinite(probe.duration)) setVideoDuration(probe.duration);
      URL.revokeObjectURL(url);
      if (objectUrlRef.current === url) objectUrlRef.current = '';
    };
    probe.onerror = () => {
      URL.revokeObjectURL(url);
      if (objectUrlRef.current === url) objectUrlRef.current = '';
    };
    probe.src = url;
  }, [createJob, jobId]);

  const handleUpload = () => {
    if (!file || !segmentValid || !bannerDurationValid || busy) return;
    setTransferError('');
    setUploadProgress({ percent: 0, loaded: 0, total: 0 });
    createJob.mutate(
      { data: { file, ...(bannerFile ? { bannerFile } : {}), segmentSeconds: segmentValue } },
      {
        onSuccess: (result) => {
          setJobId(result.id);
          setVideoDuration(result.durationSeconds);
        },
        onError: (error) => setTransferError(error instanceof Error ? error.message : 'Не удалось загрузить видео.'),
      },
    );
  };

  const handleDownload = async () => {
    if (!job || job.status !== 'completed' || isDownloading) return;
    setDownloadError('');
    setIsDownloading(true);
    setDownloadProgress({ percent: 0, loaded: 0, total: 0 });
    try {
      const result = await downloadQuery.refetch();
      if (result.error) throw result.error;
      if (!result.data) throw new Error('Архив не получен. Попробуйте ещё раз.');
      const baseName = job.fileName.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '-') || 'video';
      saveBlob(result.data, `${baseName}-clips.zip`);
    } catch (error) {
      setDownloadError(error instanceof Error ? error.message : 'Не удалось скачать архив.');
    } finally {
      setIsDownloading(false);
    }
  };

  const clearFile = () => {
    setFile(null);
    setVideoDuration(0);
    setTransferError('');
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    objectUrlRef.current = '';
    if (inputRef.current) inputRef.current.value = '';
  };

  const selectBanner = (candidate?: File) => {
    if (!candidate) return;
    setTransferError('');
    if (!candidate.type.startsWith('video/') && !/\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(candidate.name)) {
      setBannerFile(null);
      setBannerDuration(0);
      setTransferError('Похоже, это не видео. Выберите видеофайл для окна-вставки.');
      return;
    }
    if (candidate.size > MAX_FILE_BYTES) {
      setBannerFile(null);
      setBannerDuration(0);
      setTransferError('Файл вставки больше 2 ГБ. Выберите файл меньшего размера.');
      return;
    }
    setBannerFile(candidate);
    setBannerDuration(0);
    const url = URL.createObjectURL(candidate);
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => {
      if (Number.isFinite(probe.duration) && probe.duration > 0) setBannerDuration(probe.duration);
      else setBannerDuration(-1);
      URL.revokeObjectURL(url);
    };
    probe.onerror = () => {
      setBannerDuration(-1);
      setTransferError('Не удалось прочитать длительность видео-вставки. Выберите другой файл.');
      URL.revokeObjectURL(url);
    };
    probe.src = url;
  };

  const clearBanner = () => {
    setBannerFile(null);
    setBannerDuration(0);
    setTransferError('');
    if (bannerInputRef.current) bannerInputRef.current.value = '';
  };

  const renderJobStatus = () => {
    if (!job && !createJob.isPending) return null;
    if (createJob.isPending) {
      const value = uploadProgress.percent;
      return (
        <section className="rounded-[22px] border border-[#e1ddd5] bg-[#fffdf9] p-5 shadow-sm sm:p-7" aria-live="polite" data-testid="status-uploading">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="mb-2 flex items-center gap-2 text-[11px] font-bold uppercase tracking-[.14em] text-[#a74730]"><Upload size={14} /> Загрузка видео</div>
              <h2 className="max-w-xl break-all font-serif text-xl font-bold tracking-[-.04em] text-[#17212e]">{file?.name}</h2>
              <p className="mt-1 text-sm text-[#747a80]">{bannerFile ? `Вставка: ${bannerFile.name}. Не закрывайте страницу до завершения передачи обоих файлов.` : 'Не закрывайте страницу до завершения загрузки.'}</p>
            </div>
            <span className="font-serif text-2xl font-extrabold tracking-[-.06em] text-[#17212e]">{value}%</span>
          </div>
          <div className="mt-6"><Meter progress={value} /></div>
          <div className="mt-3 flex justify-between text-xs text-[#747a80]">
            <span>{uploadProgress.loaded ? `${formatBytes(uploadProgress.loaded)} отправлено` : 'Подготовка передачи…'}</span>
            <span>{uploadProgress.total ? `из ${formatBytes(uploadProgress.total)}` : file ? formatBytes(file.size + (bannerFile?.size ?? 0)) : ''}</span>
          </div>
          <div className="mt-6 flex items-center gap-2 border-t border-[#eeebe5] pt-4 text-xs text-[#747a80]"><LockKeyhole size={14} /> Передача идёт напрямую на сервер по защищённому соединению</div>
        </section>
      );
    }
    if (!job) return null;
    const failed = job.status === 'failed';
    const complete = job.status === 'completed';
    const working = job.status === 'queued' || job.status === 'processing';
    return (
      <section className={`rounded-[22px] border p-5 shadow-sm sm:p-7 ${failed ? 'border-[#eacac4] bg-[#fff8f5]' : 'border-[#e1ddd5] bg-[#fffdf9]'}`} aria-live="polite" data-testid={`status-job-${job.status}`}>
        <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-start">
          <div className="flex min-w-0 items-start gap-4">
            <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${complete ? 'bg-[#e4eee8] text-[#34745c]' : failed ? 'bg-[#fbe4dc] text-[#ba4b3f]' : 'bg-[#fbe4dc] text-[#b6543e]'}`}>
              {complete ? <CheckCircle2 size={22} /> : failed ? <AlertCircle size={22} /> : <LoaderCircle size={21} className="animate-spin" />}
            </div>
            <div className="min-w-0">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className={`text-[11px] font-bold uppercase tracking-[.14em] ${failed ? 'text-[#b5473d]' : complete ? 'text-[#34745c]' : 'text-[#a74730]'}`}>
                  {job.status === 'queued' ? 'В очереди' : job.status === 'processing' ? 'Нарезаем видео' : complete ? 'Готово к скачиванию' : 'Не удалось обработать'}
                </span>
                {working && <span className="rounded-full bg-[#eeebe5] px-2 py-1 text-[10px] font-semibold text-[#747a80]">Задача {job.id.slice(0, 8)}</span>}
              </div>
              <h2 className="break-all font-serif text-xl font-bold tracking-[-.04em] text-[#17212e]">{job.fileName}</h2>
              <p className="mt-1 text-sm text-[#747a80]">
                {failed ? (job.error || 'Проверьте видео и попробуйте ещё раз.') : complete ? `${job.clipCount} ${job.clipCount === 1 ? 'клип' : job.clipCount < 5 ? 'клипа' : 'клипов'} по ${job.segmentSeconds} сек.${job.bannerDurationSeconds ? ` + ${formatDuration(job.bannerDurationSeconds)} на видео-вставку в каждом` : ''}.` : 'Оставьте эту страницу открытой — статус обновляется автоматически.'}
              </p>
            </div>
          </div>
          {complete && (
            <button
              onClick={handleDownload}
              disabled={isDownloading}
              className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-xl bg-[#172b49] px-5 text-sm font-bold text-[#fffaf3] shadow-sm transition hover:-translate-y-0.5 hover:bg-[#20395e] disabled:cursor-wait disabled:opacity-70"
              data-testid="button-download-zip"
            >
              {isDownloading ? <LoaderCircle size={17} className="animate-spin" /> : <ArrowDownToLine size={17} />}
              {isDownloading ? 'Скачиваем…' : 'Скачать ZIP'}
            </button>
          )}
        </div>
        {working && (
          <div className="mt-6">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-semibold text-[#26313c]">{job.status === 'queued' ? 'Ожидаем обработки' : 'Обработка на сервере'}</span>
              <span className="font-mono font-semibold text-[#747a80]">{job.progress}%</span>
            </div>
            <Meter progress={job.progress} tone="navy" />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[#747a80]">
              <span>{job.status === 'queued' ? 'Задача начнётся автоматически' : 'Сервер делит видео на равные отрезки'}</span>
              <span className="inline-flex items-center gap-1.5"><Clock3 size={13} /> Обычно это занимает несколько минут</span>
            </div>
          </div>
        )}
        {complete && (
          <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2 border-t border-[#eeebe5] pt-4 text-xs text-[#747a80]">
            <span className="inline-flex items-center gap-1.5"><Film size={14} /> {job.clipCount} MP4-файлов</span>
            <span className="inline-flex items-center gap-1.5"><Clock3 size={14} /> Видео {formatDuration(job.durationSeconds)}</span>
            {job.bannerDurationSeconds !== null && job.bannerDurationSeconds > 0 && <span className="inline-flex items-center gap-1.5"><PictureInPicture2 size={14} /> + {formatDuration(job.bannerDurationSeconds)} в каждом клипе</span>}
            <span className="inline-flex items-center gap-1.5"><HardDrive size={14} /> Один ZIP-архив</span>
          </div>
        )}
        {failed && (
          <div className="mt-5 flex flex-wrap gap-3">
            <button onClick={handleUpload} disabled={!file || !segmentValid} className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#e86c4f] px-4 text-sm font-bold text-white hover:bg-[#d85d42] disabled:opacity-50" data-testid="button-retry-upload">
              <RotateCcw size={15} /> Попробовать ещё раз
            </button>
            <button onClick={resetForAnother} className="inline-flex h-10 items-center gap-2 rounded-xl border border-[#e1ddd5] px-4 text-sm font-semibold text-[#26313c] hover:bg-[#f5f2ec]" data-testid="button-replace-video-failed">Выбрать другое видео</button>
          </div>
        )}
        {complete && downloadError && <p className="mt-4 flex items-center gap-2 text-sm text-[#b5473d]" role="alert" data-testid="text-download-error"><AlertCircle size={15} />{downloadError}</p>}
        {isDownloading && (
          <div className="mt-5 border-t border-[#eeebe5] pt-4" data-testid="status-downloading">
            <div className="mb-2 flex justify-between text-xs text-[#747a80]"><span>Скачивание архива</span><span>{downloadProgress.percent}%</span></div>
            <Meter progress={downloadProgress.percent} />
            <p className="mt-2 text-xs text-[#747a80]">{downloadProgress.loaded ? `${formatBytes(downloadProgress.loaded)} получено` : 'Подключаемся к серверу…'}{downloadProgress.total ? ` из ${formatBytes(downloadProgress.total)}` : ''}</p>
          </div>
        )}
        {(complete || failed) && (
          <button onClick={resetForAnother} className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-[#747a80] transition hover:text-[#17212e]" data-testid="button-new-video">
            <Plus size={16} /> Обработать другое видео
          </button>
        )}
      </section>
    );
  };

  const renderStatusSkeleton = () => (
    <section className="animate-pulse rounded-[22px] border border-[#e1ddd5] bg-[#fffdf9] p-5 shadow-sm sm:p-7" aria-label="Загружаем статус задачи" data-testid="status-job-loading">
      <div className="flex items-center gap-4">
        <div className="h-11 w-11 rounded-2xl bg-[#eeebe5]" />
        <div className="flex-1 space-y-2">
          <div className="h-3 w-24 rounded bg-[#eeebe5]" />
          <div className="h-5 w-2/3 rounded bg-[#eeebe5]" />
          <div className="h-3 w-1/2 rounded bg-[#eeebe5]" />
        </div>
      </div>
      <div className="mt-6 h-[7px] rounded-full bg-[#eeebe5]" />
      <div className="mt-3 h-3 w-2/5 rounded bg-[#eeebe5]" />
    </section>
  );

  return (
    <div className="page-enter min-h-[100dvh] bg-[#f5f2ec] text-[#17212e]">
      <header className="mx-auto flex w-full max-w-[1200px] items-center justify-between px-5 py-5 sm:px-8 lg:px-12">
        <Brand />
        <div className="flex items-center gap-2 rounded-full border border-[#e1ddd5] bg-[#f9f6f0] px-3 py-2 text-[11px] font-semibold text-[#66716f] sm:px-3.5 sm:text-xs" data-testid="text-secure-transfer">
          <span className="h-1.5 w-1.5 rounded-full bg-[#5b9a79]" />
          <LockKeyhole size={13} className="hidden sm:block" /> Безопасная передача
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1200px] px-5 pb-16 sm:px-8 lg:px-12">
        <section className="grid items-end gap-8 pb-8 pt-8 sm:pb-10 sm:pt-12 lg:grid-cols-[1fr_auto] lg:gap-12 lg:pt-[68px]">
          <div className="rise-in max-w-[690px]">
            <div className="mb-5 inline-flex items-center gap-2 rounded-full bg-[#fbe4dc] px-3 py-1.5 text-[11px] font-bold uppercase tracking-[.12em] text-[#a74730]">
              <Scissors size={13} /> Ровные клипы. Один архив.
            </div>
            <h1 className="font-serif text-[clamp(38px,6vw,68px)] font-extrabold leading-[.99] tracking-[-.065em] text-[#17212e]">
              Длинное видео.<br />
              <span className="text-[#e86c4f]">Короткие клипы.</span>
            </h1>
            <p className="mt-5 max-w-[500px] text-[15px] leading-7 text-[#667078] sm:text-base">
              Загрузите запись, задайте длину отрезка — получите все клипы в MP4, собранные в один ZIP.
            </p>
          </div>
          <div className="rise-in delay-2 hidden items-center gap-3 pb-2 lg:flex" aria-hidden="true">
            <div className="relative flex h-[68px] w-[246px] items-center gap-[5px] overflow-hidden rounded-2xl border border-[#e1ddd5] bg-[#fffaf3] px-3 shadow-sm">
              {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((item) => (
                <div key={item} className={`flex h-10 w-[19px] shrink-0 items-center justify-center rounded-[5px] ${item % 2 ? 'bg-[#f5b09d]' : 'bg-[#e86c4f]'}`}>
                  <span className="h-6 w-[2px] rounded-full bg-[#fffaf3]/75" />
                </div>
              ))}
              <div className="absolute left-[82px] top-0 h-full w-[2px] bg-[#172b49]" />
              <div className="absolute left-[163px] top-0 h-full w-[2px] bg-[#172b49]" />
              <div className="absolute bottom-2 left-3 rounded bg-[#172b49] px-1.5 py-0.5 font-mono text-[8px] text-white">00:00</div>
              <div className="absolute bottom-2 right-3 rounded bg-[#172b49] px-1.5 py-0.5 font-mono text-[8px] text-white">01:30</div>
            </div>
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#172b49] text-[#fffaf3]">
              <ChevronDown className="-rotate-90" size={18} />
            </div>
            <div className="flex h-[68px] w-[64px] flex-col items-center justify-center gap-1 rounded-2xl border border-[#e1ddd5] bg-[#fffaf3] text-[#e86c4f] shadow-sm">
              <Film size={22} />
              <span className="font-mono text-[8px] font-bold text-[#747a80]">MP4 × 3</span>
            </div>
          </div>
        </section>

        <section className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_310px] lg:gap-7">
          <div className="space-y-5">
            {jobId && statusQuery.isLoading && renderStatusSkeleton()}
            {renderJobStatus()}
            {!jobId && !createJob.isPending && (
              <div className="overflow-hidden rounded-[24px] border border-[#e1ddd5] bg-[#fffdf9] shadow-[0_12px_32px_rgba(35,39,42,.055)]">
                <div className="border-b border-[#eeebe5] px-5 py-5 sm:px-8 sm:py-6">
                  <div className="flex items-center gap-3">
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#172b49] font-mono text-[11px] font-bold text-white">01</span>
                    <h2 className="font-serif text-lg font-bold tracking-[-.035em]">Выберите видео</h2>
                    <span className="ml-auto hidden text-xs text-[#8b8e8f] sm:block">MP4, MOV и другие форматы</span>
                  </div>
                  <div
                    role="button"
                    tabIndex={0}
                    className={`drop-zone mt-5 flex min-h-[146px] w-full items-center gap-4 rounded-[18px] border border-dashed px-4 py-5 text-left sm:px-6 ${isDragging ? 'border-[#e86c4f] bg-[#fdf0eb]' : 'border-[#d7d2c9] bg-[#faf8f3] hover:border-[#e86c4f] hover:bg-[#fdf8f3]'}`}
                    onClick={() => inputRef.current?.click()}
                    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inputRef.current?.click(); } }}
                    onDragOver={(event) => { event.preventDefault(); setIsDragging(true); }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={(event) => { event.preventDefault(); setIsDragging(false); selectFile(event.dataTransfer.files?.[0]); }}
                    data-testid="button-choose-video"
                  >
                    <input
                      ref={inputRef}
                      type="file"
                      accept="video/*,.mp4,.mov,.m4v,.mkv,.webm,.avi"
                      className="sr-only"
                      onChange={(event) => selectFile(event.target.files?.[0])}
                      data-testid="input-video-file"
                    />
                    {file ? (
                      <>
                        <FileGlyph />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-bold text-[#17212e]" data-testid="text-selected-file">{file.name}</span>
                          <span className="mt-1 block text-xs text-[#747a80]">{formatBytes(file.size)}{videoDuration ? ` · ${formatDuration(videoDuration)}` : ''}</span>
                          <span className="mt-2 block text-xs font-semibold text-[#b34f37]">Нажмите, чтобы заменить видео</span>
                        </span>
                        <button
                          type="button"
                          aria-label="Убрать выбранное видео"
                          onClick={(event) => { event.stopPropagation(); clearFile(); }}
                          onKeyDown={(event) => event.stopPropagation()}
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[#747a80] hover:bg-[#eeebe5] hover:text-[#17212e]"
                          data-testid="button-clear-file"
                        ><X size={17} /></button>
                      </>
                    ) : (
                      <>
                        <div className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl ${isDragging ? 'bg-[#e86c4f] text-white' : 'bg-[#fbe4dc] text-[#c4553d]'}`}><Upload size={21} /></div>
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-bold text-[#17212e]">{isDragging ? 'Отпустите файл здесь' : 'Перетащите видео сюда'}</span>
                          <span className="mt-1 block text-xs leading-5 text-[#747a80]">Или выберите файл на устройстве. Размер до 2 ГБ.</span>
                        </span>
                        <span className="hidden shrink-0 rounded-xl border border-[#e1ddd5] bg-[#fffdf9] px-4 py-2.5 text-xs font-bold text-[#26313c] sm:block">Выбрать видео</span>
                      </>
                    )}
                  </div>
                  <p className="mt-3 flex items-center gap-1.5 text-[11px] text-[#858b8d] sm:hidden"><HardDrive size={13} /> Максимальный размер файла — 2 ГБ</p>
                </div>

                <div className="border-b border-[#eeebe5] px-5 py-5 sm:px-8 sm:py-6">
                  <div className="mb-4 flex items-center gap-3">
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#172b49] font-mono text-[11px] font-bold text-white">02</span>
                    <div className="min-w-0">
                      <h2 className="font-serif text-lg font-bold tracking-[-.035em]">Видео-вставка <span className="font-sans text-sm font-medium text-[#858b8d]">(необязательно)</span></h2>
                      <p className="mt-0.5 text-xs leading-5 text-[#747a80]">Небольшое окно поверх стоп-кадра в середине каждого клипа. До 60 секунд и не длиннее выбранного клипа.</p>
                    </div>
                  </div>
                  <input
                    ref={bannerInputRef}
                    type="file"
                    accept="video/*,.mp4,.mov,.m4v,.mkv,.webm,.avi"
                    className="sr-only"
                    onChange={(event) => selectBanner(event.target.files?.[0])}
                    data-testid="input-banner-video"
                  />
                  {bannerFile ? (
                    <div className="flex items-center gap-3 rounded-[16px] border border-[#e1ddd5] bg-[#faf8f3] p-3.5 sm:px-4" data-testid="text-banner-selected">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#e8edf2] text-[#172b49]"><PictureInPicture2 size={19} /></div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-bold text-[#17212e]">{bannerFile.name}</p>
                        <p className="mt-1 text-xs text-[#747a80]">{formatBytes(bannerFile.size)}{bannerDuration > 0 ? ` · ${formatDuration(bannerDuration)}` : bannerDuration < 0 ? ' · не удалось прочитать длительность' : ' · считываем длительность'}</p>
                      </div>
                      <button type="button" onClick={clearBanner} aria-label="Убрать видео-вставку" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[#747a80] hover:bg-[#eeebe5] hover:text-[#17212e]" data-testid="button-clear-banner"><X size={17} /></button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => bannerInputRef.current?.click()}
                      className="flex min-h-[68px] w-full items-center gap-3 rounded-[16px] border border-dashed border-[#d7d2c9] bg-[#faf8f3] px-4 py-3 text-left transition hover:border-[#e86c4f] hover:bg-[#fdf8f3]"
                      data-testid="button-choose-banner"
                    >
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#e8edf2] text-[#172b49]"><PictureInPicture2 size={19} /></span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-bold text-[#17212e]">Добавить видео в маленьком окне</span>
                        <span className="mt-1 block text-xs text-[#747a80]">Его изображение и звук появятся на время вставки</span>
                      </span>
                      <span className="hidden rounded-xl border border-[#e1ddd5] bg-[#fffdf9] px-3 py-2 text-xs font-bold text-[#26313c] sm:block">Выбрать</span>
                    </button>
                  )}
                  {bannerFile && (
                    <p className="mt-3 rounded-xl bg-[#f1f3f3] px-3.5 py-3 text-xs leading-[1.6] text-[#596067]" data-testid="text-banner-behavior">
                      На время вставки основное видео и его звук остановятся на кадре. После вставки воспроизведение продолжится с той же точки. Каждый клип станет длиннее на {bannerDuration ? formatDuration(bannerDuration) : 'длительность вставки'}.
                    </p>
                  )}
                  {bannerFile && bannerDuration > 0 && segmentValid && bannerDuration > bannerDurationLimit + 0.1 && (
                    <p className="mt-3 text-xs text-[#b5473d]" role="alert" data-testid="text-banner-duration-validation">
                      Выберите баннер не длиннее {bannerDurationLimit} секунд или увеличьте длину клипа.
                    </p>
                  )}
                  {bannerFile && bannerDuration < 0 && (
                    <p className="mt-3 text-xs text-[#b5473d]" role="alert" data-testid="text-banner-file-error">
                      Не удалось прочитать видео-вставку. Попробуйте другой файл.
                    </p>
                  )}
                </div>

                <div className="px-5 py-5 sm:px-8 sm:py-6">
                  <div className="mb-4 flex items-center gap-3">
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#172b49] font-mono text-[11px] font-bold text-white">03</span>
                    <div>
                      <h2 className="font-serif text-lg font-bold tracking-[-.035em]">Длина одного клипа</h2>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {PRESETS.map((seconds) => {
                      const selected = !isCustom && segmentSeconds === seconds;
                      return (
                        <button
                          key={seconds}
                          onClick={() => { setIsCustom(false); setSegmentSeconds(seconds); setTransferError(''); }}
                          className={`inline-flex h-10 min-w-[67px] items-center justify-center gap-1.5 rounded-xl border px-3 text-sm font-semibold transition ${selected ? 'border-[#172b49] bg-[#172b49] text-white shadow-sm' : 'border-[#e1ddd5] bg-[#fffdf9] text-[#485057] hover:border-[#a9aca9] hover:bg-[#faf8f3]'}`}
                          aria-pressed={selected}
                          data-testid={`button-preset-${seconds}`}
                        >
                          {selected && <Check size={14} />} {seconds >= 60 ? `${seconds / 60} мин` : `${seconds} сек`}
                        </button>
                      );
                    })}
                    <button
                      onClick={() => { setIsCustom(true); setCustomSeconds(customSeconds || '45'); }}
                      className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border px-3 text-sm font-semibold transition ${isCustom ? 'border-[#172b49] bg-[#172b49] text-white' : 'border-[#e1ddd5] bg-[#fffdf9] text-[#485057] hover:border-[#a9aca9] hover:bg-[#faf8f3]'}`}
                      aria-pressed={isCustom}
                      data-testid="button-custom-duration"
                    >
                      {isCustom ? <Check size={14} /> : <Plus size={14} />} Своя
                    </button>
                  </div>
                  {isCustom && (
                    <div className="mt-3 flex flex-wrap items-center gap-3" data-testid="panel-custom-duration">
                      <label htmlFor="custom-seconds" className="text-xs font-semibold text-[#596067]">Длительность в секундах</label>
                      <input
                        id="custom-seconds"
                        type="number"
                        min={15}
                        max={1800}
                        step={1}
                        value={customSeconds}
                        onChange={(event) => setCustomSeconds(event.target.value)}
                        className="h-10 w-28 rounded-xl border border-[#d8d3ca] bg-[#faf8f3] px-3 font-mono text-sm font-semibold text-[#17212e]"
                        data-testid="input-custom-duration"
                      />
                      <span className="text-xs text-[#858b8d]">От 15 секунд до 30 минут</span>
                    </div>
                  )}
                  {isCustom && customSeconds && !segmentValid && <p className="mt-2 text-xs text-[#b5473d]" role="alert" data-testid="text-duration-validation">Введите целое число от 15 до 1800 секунд.</p>}

                  <div className="mt-5 flex flex-col gap-4 border-t border-[#eeebe5] pt-5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-h-[40px]">
                      {file && estimatedClips ? (
                        <div className="flex items-center gap-3" data-testid="text-clip-estimate">
                          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#fbe4dc] text-[#b34f37]"><Clapperboard size={17} /></div>
                          <div>
                            <p className="text-sm font-bold text-[#26313c]">Примерно {estimatedClips} {estimatedClips === 1 ? 'клип' : estimatedClips < 5 ? 'клипа' : 'клипов'}</p>
                            <p className="text-[11px] text-[#858b8d]">{bannerFile ? `К каждому добавится ${bannerDuration ? formatDuration(bannerDuration) : 'длительность вставки'}` : 'Последний клип может быть короче'}</p>
                          </div>
                        </div>
                      ) : (
                        <p className="flex items-center gap-2 text-xs text-[#858b8d]"><Clock3 size={14} /> Все части будут одинаковой длины</p>
                      )}
                    </div>
                    <button
                      onClick={handleUpload}
                      disabled={!file || !segmentValid || !bannerDurationValid || busy}
                      className="inline-flex h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#e86c4f] px-5 text-sm font-bold text-white shadow-[0_4px_12px_rgba(232,108,79,.2)] transition hover:-translate-y-0.5 hover:bg-[#d95d42] disabled:cursor-not-allowed disabled:transform-none disabled:bg-[#d7d2c9] disabled:text-[#868984] disabled:shadow-none sm:w-auto sm:min-w-[180px]"
                      data-testid="button-upload-and-split"
                    >
                      <Scissors size={17} /> Загрузить и нарезать
                    </button>
                  </div>
                  {bannerFile && estimatedClips && bannerDuration > 0 && <p className="mt-3 text-xs text-[#747a80]" data-testid="text-total-banner-time">Общее дополнительное время в архиве: примерно {formatDuration(estimatedClips * bannerDuration)}.</p>}
                  {transferError && <p className="mt-4 flex items-start gap-2 rounded-xl bg-[#fff0ed] px-3.5 py-3 text-sm text-[#a83f35]" role="alert" data-testid="text-transfer-error"><AlertCircle size={17} className="mt-0.5 shrink-0" />{transferError}</p>}
                </div>
              </div>
            )}
            {statusQuery.isError && !job && (
              <div className="flex items-center justify-between gap-4 rounded-2xl border border-[#eacac4] bg-[#fff8f5] p-4 text-sm text-[#9c443b]" role="alert" data-testid="status-job-error">
                <span className="flex items-center gap-2"><AlertCircle size={17} /> Не удалось получить статус обработки.</span>
                <div className="flex items-center gap-3">
                  <button onClick={() => statusQuery.refetch()} className="font-bold underline underline-offset-2" data-testid="button-retry-status">Повторить</button>
                  <button onClick={resetForAnother} className="font-bold underline underline-offset-2" data-testid="button-reset-status">Сбросить</button>
                </div>
              </div>
            )}
          </div>

          <aside className="space-y-4">
            <div className="rounded-[22px] border border-[#e1ddd5] bg-[#eee9df] p-5 sm:p-6">
              <div className="mb-4 flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-[.14em] text-[#747a80]">Как это работает</span>
                <Zap size={16} className="text-[#e86c4f]" />
              </div>
              <div className="space-y-4">
                {[
                  { num: '01', title: 'Загрузите видео', text: 'Файл до 2 ГБ передаётся на сервер.' },
                  { num: '02', title: 'Выберите интервал', text: 'От 15 секунд до 30 минут на клип.' },
                  { num: '03', title: 'Скачайте архив', text: 'Все части — в одном ZIP, каждая в MP4.' },
                ].map((step, index) => (
                  <div className="flex gap-3" key={step.num} data-testid={`text-how-step-${index + 1}`}>
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#d8d1c6] font-mono text-[10px] font-bold text-[#a74730]">{step.num}</span>
                    <div><p className="text-[13px] font-bold leading-5 text-[#26313c]">{step.title}</p><p className="mt-0.5 text-xs leading-[1.55] text-[#747a80]">{step.text}</p></div>
                  </div>
                ))}
              </div>
              <div className="mt-5 border-t border-[#dcd5ca] pt-4">
                <p className="flex items-center gap-2 text-xs font-semibold text-[#66716f]"><ShieldCheck size={15} className="text-[#5b8c70]" /> Видео обрабатывается на сервере</p>
              </div>
            </div>

            <div className="relative overflow-hidden rounded-[22px] bg-[#172b49] p-5 text-[#fffaf3] sm:p-6">
              <div className="film-strip pointer-events-none absolute inset-y-0 right-0 w-24 opacity-[.14]" />
              <div className="relative">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 text-[#f58c6e]"><Film size={18} /></div>
                <p className="mt-4 font-serif text-[19px] font-bold leading-[1.25] tracking-[-.04em]">Никаких сюрпризов<br />в нарезке.</p>
                <p className="mt-2 max-w-[225px] text-xs leading-5 text-[#d4d8df]">Клип начинается ровно там, где закончился предыдущий. Без пропусков и наложений.</p>
                <div className="mt-4 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[.12em] text-[#ffb39e]"><CheckCircle2 size={13} /> Фиксированная длина</div>
              </div>
            </div>

            <div className="flex items-start gap-3 px-2 py-1 text-[11px] leading-[1.6] text-[#858b8d]" data-testid="text-processing-note">
              <LockKeyhole size={14} className="mt-0.5 shrink-0 text-[#a3a59f]" />
              <p>Большие файлы могут загружаться дольше. Прогресс передачи и обработки отображается отдельно.</p>
            </div>
          </aside>
        </section>

        <footer className="mt-10 flex flex-col gap-2 border-t border-[#e1ddd5] pt-5 text-[11px] text-[#858b8d] sm:flex-row sm:items-center sm:justify-between">
          <span className="flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-[#5b9a79]" /> Простая нарезка по времени — без изменения оригинального ритма</span>
          <span>MP4 на выходе · ZIP для скачивания</span>
        </footer>
      </main>
    </div>
  );
}

function Router() {
  return (
    <RoutedErrorBoundary>
      <Switch>
        <Route path="/" component={Home} />
        <Route component={NotFound} />
      </Switch>
    </RoutedErrorBoundary>
  );
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <Router />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
