import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import { Directory, File, Paths, UploadType } from 'expo-file-system';
import type { UploadProgress, UploadResult } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  getCreateVideoSplitJobUrl,
  getDownloadVideoSplitJobUrl,
  getGetVideoSplitJobQueryKey,
  useGetVideoSplitJob,
} from '@workspace/api-client-react';
import type { VideoSplitJob } from '@workspace/api-client-react';
import { useColors } from '@/hooks/useColors';

const maxFileSize = 2 * 1024 * 1024 * 1024;
const clipLengths = [
  { seconds: 30, label: '30 сек' },
  { seconds: 60, label: '1 мин' },
  { seconds: 120, label: '2 мин' },
  { seconds: 300, label: '5 мин' },
];
type TransferProgress = {
  sentBytes: number;
  totalBytes: number;
  percent: number;
};

const emptyProgress: TransferProgress = {
  sentBytes: 0,
  totalBytes: 0,
  percent: 0,
};

function formatDuration(seconds: number): string {
  const wholeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const remainder = wholeSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  }
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function formatFileSize(bytes: number | null | undefined): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} ГБ`;
  }
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} МБ`;
}

function formatTransferBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function toTransferProgress(sentBytes: number, totalBytes: number): TransferProgress {
  const safeSentBytes = Math.max(0, sentBytes);
  const safeTotalBytes = Math.max(0, totalBytes);
  return {
    sentBytes: safeSentBytes,
    totalBytes: safeTotalBytes,
    percent:
      safeTotalBytes > 0
        ? Math.min(99, Math.floor((safeSentBytes / safeTotalBytes) * 100))
        : 0,
  };
}

function absoluteApiUrl(path: string): string {
  const domain = process.env.EXPO_PUBLIC_DOMAIN;
  if (!domain) throw new Error('Адрес сервиса обработки не настроен.');
  return new URL(path, `https://${domain}`).toString();
}

function uploadVideoOnNative(
  file: File,
  url: string,
  segmentSeconds: number,
  onProgress: (progress: UploadProgress) => void,
): Promise<UploadResult> {
  return file
    .createUploadTask(url, {
      uploadType: UploadType.MULTIPART,
      fieldName: 'file',
      mimeType: file.type || 'video/mp4',
      parameters: { segmentSeconds: String(segmentSeconds) },
      onProgress,
    })
    .uploadAsync();
}

function uploadVideoOnWeb(
  file: Blob,
  fileName: string,
  url: string,
  segmentSeconds: number,
  onProgress: (progress: UploadProgress) => void,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const body = new FormData();
    body.append('file', file, fileName);
    body.append('segmentSeconds', String(segmentSeconds));

    const request = new XMLHttpRequest();
    request.open('POST', url);
    request.upload.onprogress = (event) => {
      onProgress({ bytesSent: event.loaded, totalBytes: event.total });
    };
    request.onload = () => {
      resolve({
        body: request.responseText,
        status: request.status,
        headers: {},
      });
    };
    request.onerror = () => reject(new Error('Network error'));
    request.onabort = () => reject(new Error('Upload cancelled'));
    request.send(body);
  });
}

function downloadZipOnWeb(
  url: string,
  onProgress: (progress: TransferProgress) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('GET', url);
    request.responseType = 'blob';
    request.onprogress = (event) => {
      onProgress(toTransferProgress(event.loaded, event.lengthComputable ? event.total : 0));
    };
    request.onload = () => {
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(`HTTP ${request.status}`));
        return;
      }

      const blob = request.response as Blob;
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = 'clips.zip';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      resolve();
    };
    request.onerror = () => reject(new Error('Network error'));
    request.onabort = () => reject(new Error('Download cancelled'));
    request.send();
  });
}

function pluralClips(count: number): string {
  const lastTwo = count % 100;
  const last = count % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return `${count} клипов`;
  if (last === 1) return `${count} клип`;
  if (last >= 2 && last <= 4) return `${count} клипа`;
  return `${count} клипов`;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message;
    if (message.includes('413')) {
      return 'Файл слишком большой. Максимальный размер — 2 ГБ.';
    }
    if (message.includes('400')) {
      return 'Не удалось прочитать это видео. Попробуйте файл MP4 или MOV.';
    }
    return 'Не удалось отправить видео. Проверьте подключение и повторите попытку.';
  }
  return 'Не удалось отправить видео. Попробуйте ещё раз.';
}

export default function HomeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [video, setVideo] = useState<ImagePicker.ImagePickerAsset | null>(null);
  const [segmentSeconds, setSegmentSeconds] = useState<number>(60);
  const [jobId, setJobId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showSettingsButton, setShowSettingsButton] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<TransferProgress>(emptyProgress);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [downloadComplete, setDownloadComplete] = useState<boolean>(false);
  const [downloadProgress, setDownloadProgress] = useState<TransferProgress>(emptyProgress);
  const lastCelebratedJob = useRef<string | null>(null);

  const jobQuery = useGetVideoSplitJob(jobId ?? '', {
    query: {
      queryKey: getGetVideoSplitJobQueryKey(jobId ?? ''),
      enabled: Boolean(jobId),
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        return status === 'queued' || status === 'processing' ? 1200 : false;
      },
    },
  });

  const job = jobQuery.data as VideoSplitJob | undefined;
  const isProcessing =
    isUploading || job?.status === 'queued' || job?.status === 'processing';
  const estimatedClipCount = useMemo(() => {
    const durationSeconds = video?.duration ? video.duration / 1000 : 0;
    return durationSeconds > 0 ? Math.ceil(durationSeconds / segmentSeconds) : null;
  }, [segmentSeconds, video?.duration]);
  const fileSize = formatFileSize(video?.fileSize);

  useEffect(() => {
    if (
      job?.status === 'completed' &&
      job.id !== lastCelebratedJob.current
    ) {
      lastCelebratedJob.current = job.id;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  }, [job?.id, job?.status]);

  async function selectVideo(): Promise<void> {
    setErrorMessage(null);
    setShowSettingsButton(false);

    if (Platform.OS !== 'web') {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        setErrorMessage('Нужен доступ к видео в медиатеке устройства.');
        setShowSettingsButton(!permission.canAskAgain);
        return;
      }
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      allowsMultipleSelection: false,
      quality: 1,
    });

    if (result.canceled || !result.assets[0]) return;

    const selectedVideo = result.assets[0];
    if (selectedVideo.fileSize && selectedVideo.fileSize > maxFileSize) {
      setErrorMessage('Файл больше 2 ГБ. Выберите видео меньшего размера.');
      return;
    }

    setVideo(selectedVideo);
    setJobId(null);
    setErrorMessage(null);
    setUploadProgress(emptyProgress);
    setDownloadProgress(emptyProgress);
    setDownloadComplete(false);
    void Haptics.selectionAsync();
  }

  function startOver(): void {
    setJobId(null);
    setVideo(null);
    setErrorMessage(null);
    setUploadProgress(emptyProgress);
    setDownloadProgress(emptyProgress);
    setDownloadComplete(false);
  }

  async function startProcessing(): Promise<void> {
    if (!video || isProcessing) return;
    setErrorMessage(null);
    setIsUploading(true);
    setUploadProgress(emptyProgress);

    try {
      const uploadUrl = absoluteApiUrl(getCreateVideoSplitJobUrl());
      const onProgress = (progress: UploadProgress) => {
        setUploadProgress(toTransferProgress(progress.bytesSent, progress.totalBytes));
      };
      let result: UploadResult;

      if (Platform.OS === 'web') {
        let browserFile: Blob | undefined = video.file;
        if (!browserFile) {
          const response = await fetch(video.uri);
          if (!response.ok) throw new Error('Could not read selected video.');
          browserFile = await response.blob();
        }
        if (!browserFile) throw new Error('Could not read selected video.');
        result = await uploadVideoOnWeb(
          browserFile,
          video.fileName ?? 'video.mp4',
          uploadUrl,
          segmentSeconds,
          onProgress,
        );
      } else {
        result = await uploadVideoOnNative(
          new File(video.uri),
          uploadUrl,
          segmentSeconds,
          onProgress,
        );
      }

      if (result.status < 200 || result.status >= 300) {
        let serverMessage = '';
        try {
          const responseBody = JSON.parse(result.body) as { error?: string };
          serverMessage = responseBody.error ?? '';
        } catch {
          serverMessage = '';
        }
        throw new Error(`HTTP ${result.status} ${serverMessage}`);
      }

      const createdJob = JSON.parse(result.body) as VideoSplitJob;
      if (!createdJob.id) throw new Error('Server returned an invalid job response.');
      setUploadProgress((progress) => ({
        ...progress,
        sentBytes: progress.totalBytes || progress.sentBytes,
        percent: 100,
      }));
      setJobId(createdJob.id);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } catch (error) {
      setErrorMessage(getErrorMessage(error));
    } finally {
      setIsUploading(false);
    }
  }

  async function downloadClips(): Promise<void> {
    if (!job) return;
    setIsDownloading(true);
    setDownloadComplete(false);
    setDownloadProgress(emptyProgress);
    setErrorMessage(null);

    try {
      const downloadUrl = absoluteApiUrl(getDownloadVideoSplitJobUrl(job.id));

      if (Platform.OS === 'web') {
        await downloadZipOnWeb(downloadUrl, setDownloadProgress);
      } else {
        const downloadDirectory = new Directory(Paths.cache, 'clip-cutter');
        if (!downloadDirectory.exists) {
          downloadDirectory.create({ idempotent: true, intermediates: true });
        }
        const destination = new File(downloadDirectory, `${job.id}.zip`);
        const archive = await File.downloadFileAsync(downloadUrl, destination, {
          idempotent: true,
          onProgress: ({ bytesWritten, totalBytes }) => {
            setDownloadProgress(
              toTransferProgress(bytesWritten, totalBytes),
            );
          },
        });
        setDownloadProgress((progress) => ({
          ...progress,
          sentBytes: progress.totalBytes || progress.sentBytes,
          percent: 100,
        }));
        await Sharing.shareAsync(archive.uri, {
          dialogTitle: 'Сохранить готовые клипы',
          mimeType: 'application/zip',
        });
      }
      setDownloadComplete(true);
    } catch {
      setErrorMessage('Не удалось скачать архив. Проверьте подключение и попробуйте ещё раз.');
    } finally {
      setIsDownloading(false);
    }
  }

  const styles = createStyles(colors);
  const webInsets = Platform.OS === 'web';

  return (
    <SafeAreaView
      edges={['top', 'left', 'right']}
      style={[styles.safeArea, { backgroundColor: colors.background }]}
    >
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            paddingTop: webInsets ? Math.max(67, insets.top) : 14,
            paddingBottom: webInsets ? 34 : Math.max(insets.bottom, 24),
          },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topBar}>
          <View style={styles.brand}>
            <Image source={require('../assets/images/icon.png')} style={styles.brandIcon} />
            <Text style={styles.brandName}>КЛИПЫ</Text>
          </View>
          <View style={styles.localBadge}>
            <View style={styles.localDot} />
            <Text style={styles.localBadgeText}>ВИДЕО → КЛИПЫ</Text>
          </View>
        </View>

        <View style={styles.intro}>
          <Text style={styles.kicker}>ПРОСТАЯ НАРЕЗКА ВИДЕО</Text>
          <Text style={styles.title}>
            Длинное видео.
            {'\n'}
            <Text style={styles.titleAccent}>Короткие клипы.</Text>
          </Text>
          <Text style={styles.description}>
            Выберите ролик и задайте длину фрагментов. Остальное сделаем мы.
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={video ? 'Выбрать другое видео' : 'Выбрать видео'}
          testID="choose-video"
          onPress={() => void selectVideo()}
          style={({ pressed }) => [
            styles.uploadCard,
            video && styles.uploadCardSelected,
            pressed && styles.pressed,
          ]}
        >
          <View style={styles.uploadIconWrap}>
            <Ionicons
              name={video ? 'videocam' : 'cloud-upload-outline'}
              size={25}
              color={colors.primary}
            />
          </View>
          <View style={styles.uploadTextBlock}>
            <Text style={styles.uploadTitle}>
              {video ? 'Видео выбрано' : 'Выберите видео'}
            </Text>
            <Text style={styles.uploadSubtitle}>
              {video
                ? video.fileName ?? 'Нажмите, чтобы заменить'
                : 'Из медиатеки телефона'}
            </Text>
            <Text style={styles.uploadHint}>
              {video
                ? [
                    video.duration ? formatDuration(video.duration / 1000) : null,
                    fileSize,
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Можно выбрать другое видео'
                : 'MP4 или MOV · до 2 ГБ'}
            </Text>
          </View>
          <Ionicons
            name={video ? 'swap-horizontal-outline' : 'arrow-up-outline'}
            size={21}
            color={colors.mutedForeground}
          />
        </Pressable>

        {showSettingsButton && (
          <Pressable
            accessibilityRole="button"
            onPress={() => void Linking.openSettings()}
            style={styles.settingsButton}
          >
            <Text style={styles.settingsButtonText}>Открыть настройки доступа</Text>
            <Ionicons name="open-outline" size={15} color={colors.primary} />
          </Pressable>
        )}

        <View style={styles.sectionHeading}>
          <View>
            <Text style={styles.sectionTitle}>Длина клипа</Text>
            <Text style={styles.sectionSubtitle}>Все отрезки будут примерно одинаковыми</Text>
          </View>
          <Ionicons name="options-outline" size={19} color={colors.mutedForeground} />
        </View>

        <View style={styles.lengthOptions}>
          {clipLengths.map((option) => {
            const selected = segmentSeconds === option.seconds;
            return (
              <Pressable
                key={option.seconds}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                testID={`clip-length-${option.seconds}`}
                onPress={() => {
                  setSegmentSeconds(option.seconds);
                  void Haptics.selectionAsync();
                }}
                style={({ pressed }) => [
                  styles.lengthOption,
                  selected && styles.lengthOptionSelected,
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  style={[
                    styles.lengthOptionText,
                    selected && styles.lengthOptionTextSelected,
                  ]}
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.summaryCard}>
          <View style={styles.summaryIcon}>
            <Ionicons name="cut-outline" size={19} color={colors.accentForeground} />
          </View>
          <View style={styles.summaryText}>
            <Text style={styles.summaryTitle}>
              {estimatedClipCount
                ? `На выходе — ${pluralClips(estimatedClipCount)}`
                : 'Выберите видео'}
            </Text>
            <Text style={styles.summaryDescription}>
              {estimatedClipCount
                ? `Каждый примерно по ${formatDuration(segmentSeconds)}`
                : 'Покажем количество после выбора ролика'}
            </Text>
          </View>
          <Ionicons name="sparkles-outline" size={18} color={colors.primary} />
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !video || isProcessing }}
          testID="start-splitting"
          disabled={!video || isProcessing}
          onPress={startProcessing}
          style={({ pressed }) => [
            styles.primaryButton,
            (!video || isProcessing) && styles.primaryButtonDisabled,
            pressed && video && !isProcessing && styles.pressed,
          ]}
        >
          <Ionicons
            name={isUploading ? 'cloud-upload-outline' : isProcessing ? 'hourglass-outline' : 'cut'}
            size={19}
            color={colors.primaryForeground}
          />
          <Text style={styles.primaryButtonText}>
            {isUploading
              ? `Загружаем видео · ${uploadProgress.percent}%`
              : isProcessing
                ? 'Нарезаем видео…'
                : estimatedClipCount
                  ? `Разрезать на ${pluralClips(estimatedClipCount)}`
                  : 'Начать нарезку'}
          </Text>
          {!isProcessing && <Ionicons name="arrow-forward" size={17} color={colors.primaryForeground} />}
        </Pressable>

        {isUploading && (
          <View style={styles.transferCard}>
            <View style={styles.transferHeader}>
              <View style={styles.transferTitleGroup}>
                <Ionicons name="cloud-upload-outline" size={17} color={colors.primary} />
                <Text style={styles.transferTitle}>Загрузка видео</Text>
              </View>
              <Text style={styles.transferPercent}>{uploadProgress.percent}%</Text>
            </View>
            <View
              accessibilityRole="progressbar"
              accessibilityValue={{ min: 0, max: 100, now: uploadProgress.percent }}
              style={styles.transferTrack}
            >
              <View
                style={[
                  styles.transferFill,
                  { width: `${uploadProgress.percent}%` },
                ]}
              />
            </View>
            <View style={styles.transferBytesRow}>
              <Text style={styles.transferBytes}>
                Передано {formatTransferBytes(uploadProgress.sentBytes)}
              </Text>
              {uploadProgress.totalBytes > 0 && (
                <Text style={styles.transferBytes}>
                  из {formatTransferBytes(uploadProgress.totalBytes)}
                </Text>
              )}
            </View>
          </View>
        )}

        {job && (job.status === 'queued' || job.status === 'processing') && (
          <View style={styles.progressCard}>
            <View style={styles.progressIcon}>
              <ActivityIndicator color={colors.primary} size="small" />
            </View>
            <View style={styles.progressCopy}>
              <View style={styles.progressTitleRow}>
                <Text style={styles.progressTitle}>
                  {job.status === 'queued' ? 'Подготавливаем видео' : 'Нарезаем видео'}
                </Text>
                <Text style={styles.progressPercent}>{job.progress}%</Text>
              </View>
              <View
                accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: 100, now: job.progress }}
                style={styles.progressTrack}
              >
                <View
                  style={[
                    styles.progressFill,
                    { width: `${Math.max(4, job.progress)}%` },
                  ]}
                />
              </View>
              <Text style={styles.progressSubtitle}>
                {pluralClips(job.clipCount)} · можно дождаться завершения на этом экране
              </Text>
            </View>
          </View>
        )}

        {job?.status === 'completed' && (
          <View style={styles.resultCard}>
            <View style={styles.resultHeader}>
              <View style={styles.resultIcon}>
                <Ionicons name="checkmark" size={21} color={colors.primaryForeground} />
              </View>
              <View style={styles.resultCopy}>
                <Text style={styles.resultTitle}>Клипы готовы</Text>
                <Text style={styles.resultSubtitle}>
                  {pluralClips(job.clipCount)} · архив ZIP
                </Text>
              </View>
              <Text style={styles.doneLabel}>ГОТОВО</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              testID="download-clips"
              onPress={() => void downloadClips()}
              disabled={isDownloading}
              style={({ pressed }) => [
                styles.downloadButton,
                pressed && styles.pressed,
                isDownloading && styles.downloadButtonDisabled,
              ]}
            >
              <Ionicons name="download-outline" size={19} color={colors.primaryForeground} />
              <Text style={styles.downloadButtonText}>
                {isDownloading
                  ? `Скачиваем · ${downloadProgress.percent}%`
                  : downloadComplete
                    ? 'Скачать ещё раз'
                    : 'Сохранить клипы'}
              </Text>
            </Pressable>
            {(isDownloading || downloadComplete) && (
              <View style={[styles.transferCard, styles.downloadTransferCard]}>
                <View style={styles.transferHeader}>
                  <View style={styles.transferTitleGroup}>
                    <Ionicons
                      name={downloadComplete ? 'checkmark-circle-outline' : 'download-outline'}
                      size={17}
                      color={colors.primary}
                    />
                    <Text style={styles.transferTitle}>
                      {downloadComplete ? 'Архив скачан' : 'Скачивание клипов'}
                    </Text>
                  </View>
                  <Text style={styles.transferPercent}>{downloadProgress.percent}%</Text>
                </View>
                <View
                  accessibilityRole="progressbar"
                  accessibilityValue={{ min: 0, max: 100, now: downloadProgress.percent }}
                  style={styles.transferTrack}
                >
                  <View
                    style={[
                      styles.transferFill,
                      { width: `${downloadProgress.percent}%` },
                    ]}
                  />
                </View>
                <View style={styles.transferBytesRow}>
                  <Text style={styles.transferBytes}>
                    Скачано {formatTransferBytes(downloadProgress.sentBytes)}
                  </Text>
                  {downloadProgress.totalBytes > 0 && (
                    <Text style={styles.transferBytes}>
                      из {formatTransferBytes(downloadProgress.totalBytes)}
                    </Text>
                  )}
                </View>
              </View>
            )}
            <Pressable
              accessibilityRole="button"
              onPress={startOver}
              style={styles.newVideoButton}
            >
              <Text style={styles.newVideoButtonText}>Нарезать другое видео</Text>
              <Ionicons name="arrow-forward" size={14} color={colors.mutedForeground} />
            </Pressable>
          </View>
        )}

        {job?.status === 'failed' && (
          <View style={[styles.messageCard, styles.errorCard]}>
            <Ionicons name="alert-circle-outline" size={20} color={colors.destructive} />
            <Text style={styles.errorText}>
              {job.error ?? 'Не удалось обработать видео. Попробуйте ещё раз.'}
            </Text>
          </View>
        )}

        {jobQuery.isError && jobId && (
          <View style={[styles.messageCard, styles.errorCard]}>
            <Ionicons name="cloud-offline-outline" size={20} color={colors.destructive} />
            <Text style={styles.errorText}>Не удалось проверить ход обработки.</Text>
            <Pressable onPress={() => void jobQuery.refetch()} style={styles.retryButton}>
              <Text style={styles.retryButtonText}>Повторить</Text>
            </Pressable>
          </View>
        )}

        {errorMessage && (
          <View style={[styles.messageCard, styles.errorCard]}>
            <Ionicons name="alert-circle-outline" size={20} color={colors.destructive} />
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        )}

        <View style={styles.privacyNote}>
          <Ionicons name="lock-closed-outline" size={13} color={colors.mutedForeground} />
          <Text style={styles.privacyText}>
            Загруженные файлы и клипы автоматически удаляются через 24 часа.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function createStyles(colors: ReturnType<typeof useColors>) {
  return StyleSheet.create({
    safeArea: {
      flex: 1,
    },
    content: {
      width: '100%',
      maxWidth: 540,
      alignSelf: 'center',
      paddingHorizontal: 22,
      gap: 0,
    },
    topBar: {
      minHeight: 42,
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: 30,
    },
    brand: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
    },
    brandIcon: {
      width: 32,
      height: 32,
      borderRadius: 10,
    },
    brandName: {
      color: colors.foreground,
      fontFamily: 'Inter_700Bold',
      fontSize: 13,
      letterSpacing: 1.6,
    },
    localBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      backgroundColor: colors.accent,
      borderRadius: 99,
      paddingVertical: 7,
      paddingHorizontal: 10,
    },
    localDot: {
      width: 6,
      height: 6,
      borderRadius: 99,
      backgroundColor: colors.primary,
    },
    localBadgeText: {
      color: colors.accentForeground,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 9,
      letterSpacing: 0.7,
    },
    intro: {
      marginBottom: 25,
    },
    kicker: {
      color: colors.primary,
      fontFamily: 'Inter_700Bold',
      fontSize: 10,
      letterSpacing: 1.4,
      marginBottom: 11,
    },
    title: {
      color: colors.foreground,
      fontFamily: 'Inter_700Bold',
      fontSize: 36,
      lineHeight: 42,
      letterSpacing: -1.5,
    },
    titleAccent: {
      color: colors.primary,
    },
    description: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 14,
      lineHeight: 21,
      marginTop: 12,
      maxWidth: 330,
    },
    uploadCard: {
      minHeight: 108,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      paddingHorizontal: 16,
      paddingVertical: 16,
      backgroundColor: colors.card,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: colors.radius,
      marginBottom: 25,
    },
    uploadCardSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.card,
    },
    uploadIconWrap: {
      width: 46,
      height: 46,
      borderRadius: 15,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.accent,
    },
    uploadTextBlock: {
      flex: 1,
      minWidth: 0,
      gap: 3,
    },
    uploadTitle: {
      color: colors.foreground,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 14,
    },
    uploadSubtitle: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 12,
    },
    uploadHint: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 10,
      marginTop: 2,
    },
    settingsButton: {
      flexDirection: 'row',
      gap: 7,
      alignItems: 'center',
      alignSelf: 'flex-start',
      marginTop: -14,
      marginBottom: 20,
      paddingVertical: 6,
    },
    settingsButtonText: {
      color: colors.primary,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 12,
    },
    sectionHeading: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: 13,
    },
    sectionTitle: {
      color: colors.foreground,
      fontFamily: 'Inter_700Bold',
      fontSize: 17,
    },
    sectionSubtitle: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 11,
      marginTop: 4,
    },
    lengthOptions: {
      flexDirection: 'row',
      gap: 9,
      marginBottom: 15,
    },
    lengthOption: {
      flex: 1,
      minHeight: 44,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: colors.card,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 14,
    },
    lengthOptionSelected: {
      backgroundColor: colors.foreground,
      borderColor: colors.foreground,
    },
    lengthOptionText: {
      color: colors.secondaryForeground,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 12,
    },
    lengthOptionTextSelected: {
      color: colors.background,
    },
    summaryCard: {
      minHeight: 70,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: 16,
      backgroundColor: colors.accent,
      marginBottom: 14,
    },
    summaryIcon: {
      width: 36,
      height: 36,
      borderRadius: 12,
      backgroundColor: colors.card,
      justifyContent: 'center',
      alignItems: 'center',
    },
    summaryText: {
      flex: 1,
      gap: 3,
    },
    summaryTitle: {
      color: colors.foreground,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 13,
    },
    summaryDescription: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 11,
    },
    primaryButton: {
      minHeight: 56,
      borderRadius: 18,
      backgroundColor: colors.primary,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 11,
      paddingHorizontal: 17,
      marginBottom: 14,
    },
    primaryButtonDisabled: {
      backgroundColor: colors.mutedForeground,
      opacity: 0.56,
    },
    primaryButtonText: {
      flex: 1,
      color: colors.primaryForeground,
      fontFamily: 'Inter_700Bold',
      fontSize: 14,
      textAlign: 'center',
    },
    progressCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 13,
      borderRadius: 17,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.card,
      padding: 15,
      marginBottom: 14,
    },
    progressIcon: {
      width: 34,
      alignItems: 'center',
    },
    progressCopy: {
      flex: 1,
      gap: 7,
    },
    progressTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    progressTitle: {
      color: colors.foreground,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 13,
    },
    progressPercent: {
      color: colors.primary,
      fontFamily: 'Inter_700Bold',
      fontSize: 12,
    },
    progressTrack: {
      height: 6,
      backgroundColor: colors.muted,
      borderRadius: 99,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      backgroundColor: colors.primary,
      borderRadius: 99,
    },
    transferCard: {
      gap: 10,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.card,
      padding: 14,
      marginBottom: 14,
    },
    downloadTransferCard: {
      marginTop: 12,
      marginBottom: 4,
    },
    transferHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    transferTitleGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    transferTitle: {
      color: colors.foreground,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 12,
    },
    transferPercent: {
      color: colors.primary,
      fontFamily: 'Inter_700Bold',
      fontSize: 12,
      fontVariant: ['tabular-nums'],
    },
    transferTrack: {
      height: 8,
      backgroundColor: colors.muted,
      borderRadius: 99,
      overflow: 'hidden',
    },
    transferFill: {
      height: '100%',
      backgroundColor: colors.primary,
      borderRadius: 99,
    },
    transferBytesRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 8,
    },
    transferBytes: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 10,
      fontVariant: ['tabular-nums'],
    },
    progressSubtitle: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 10,
      lineHeight: 15,
    },
    resultCard: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: colors.radius,
      backgroundColor: colors.card,
      padding: 16,
      marginBottom: 14,
    },
    resultHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 11,
      marginBottom: 16,
    },
    resultIcon: {
      width: 38,
      height: 38,
      borderRadius: 13,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: colors.primary,
    },
    resultCopy: {
      flex: 1,
      gap: 3,
    },
    resultTitle: {
      color: colors.foreground,
      fontFamily: 'Inter_700Bold',
      fontSize: 15,
    },
    resultSubtitle: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 11,
    },
    doneLabel: {
      color: colors.accentForeground,
      fontFamily: 'Inter_700Bold',
      fontSize: 9,
      letterSpacing: 0.7,
      backgroundColor: colors.accent,
      overflow: 'hidden',
      borderRadius: 8,
      paddingVertical: 6,
      paddingHorizontal: 8,
    },
    downloadButton: {
      minHeight: 50,
      borderRadius: 15,
      backgroundColor: colors.foreground,
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      gap: 9,
    },
    downloadButtonDisabled: {
      opacity: 0.7,
    },
    downloadButtonText: {
      color: colors.background,
      fontFamily: 'Inter_600SemiBold',
      fontSize: 13,
    },
    newVideoButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 7,
      paddingTop: 15,
      paddingBottom: 2,
    },
    newVideoButtonText: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_500Medium',
      fontSize: 11,
    },
    messageCard: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 9,
      borderRadius: 14,
      padding: 13,
      marginBottom: 14,
    },
    errorCard: {
      backgroundColor: colors.accent,
    },
    errorText: {
      flex: 1,
      color: colors.accentForeground,
      fontFamily: 'Inter_500Medium',
      fontSize: 12,
      lineHeight: 18,
    },
    retryButton: {
      paddingVertical: 2,
    },
    retryButtonText: {
      color: colors.primary,
      fontFamily: 'Inter_700Bold',
      fontSize: 11,
    },
    privacyNote: {
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      gap: 6,
      marginTop: 8,
      paddingHorizontal: 6,
    },
    privacyText: {
      color: colors.mutedForeground,
      fontFamily: 'Inter_400Regular',
      fontSize: 10,
      textAlign: 'center',
    },
    pressed: {
      opacity: 0.78,
      transform: [{ scale: 0.985 }],
    },
  });
}
