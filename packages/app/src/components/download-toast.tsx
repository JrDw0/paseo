import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Check, X, XCircle } from "lucide-react-native";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useDownloadStore, formatSpeed, formatEta, type Download } from "@/stores/download-store";

const AUTO_DISMISS_DELAY = 3000;

// Icon colors are props, not styles, so each icon gets its own themed wrapper —
// `useUnistyles()` here would re-render the whole toast on every theme change.
const ThemedSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foreground,
}));
const ThemedCheck = withUnistyles(Check, (theme) => ({ color: theme.colors.primary }));
const ThemedXCircle = withUnistyles(XCircle, (theme) => ({ color: theme.colors.destructive }));
const ThemedX = withUnistyles(X, (theme) => ({ color: theme.colors.foregroundMuted }));

function getDownloadStatusText(download: Download, t: TFunction): string {
  if (download.status === "downloading") {
    if (download.progress) {
      return `${Math.round(download.progress.percent * 100)}% · ${formatSpeed(download.progress.speed)} · ${formatEta(download.progress.eta)}`;
    }
    return t("common.states.starting");
  }
  if (download.status === "complete") return t("common.states.downloadComplete");
  return download.message ?? t("common.states.downloadFailed");
}

export function DownloadToast() {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const downloads = useDownloadStore((state) => state.downloads);
  const activeDownloadId = useDownloadStore((state) => state.activeDownloadId);
  const dismissDownload = useDownloadStore((state) => state.dismissDownload);
  const cancelDownload = useDownloadStore((state) => state.cancelDownload);
  const openDownload = useDownloadStore((state) => state.openDownload);
  const saveDownload = useDownloadStore((state) => state.saveDownload);

  const activeDownload = activeDownloadId ? downloads.get(activeDownloadId) : null;
  const isDownloading = activeDownload?.status === "downloading";

  // A completed Android download waits for the user to open/save or dismiss, and
  // a row with an open share sheet must not vanish out from under it — dismissing
  // is how the cache copy gets deleted.
  const waitsForUser =
    activeDownload?.status === "complete" &&
    (Boolean(activeDownload.actionInFlight) ||
      (Platform.OS === "android" && Boolean(activeDownload.localUri)));

  const dismissTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeDownloadIdForTimer = activeDownload?.id;
  const activeStatus = activeDownload?.status;

  useEffect(() => {
    if (dismissTimeoutRef.current) {
      clearTimeout(dismissTimeoutRef.current);
      dismissTimeoutRef.current = null;
    }
    if (!activeDownloadIdForTimer || activeStatus === "downloading" || waitsForUser) {
      return;
    }
    const id = activeDownloadIdForTimer;
    dismissTimeoutRef.current = setTimeout(() => {
      dismissDownload(id);
    }, AUTO_DISMISS_DELAY);
    return () => {
      if (dismissTimeoutRef.current) {
        clearTimeout(dismissTimeoutRef.current);
        dismissTimeoutRef.current = null;
      }
    };
  }, [activeDownloadIdForTimer, activeStatus, waitsForUser, dismissDownload]);

  const handleDismiss = useCallback(() => {
    if (!activeDownload) {
      return;
    }
    // While bytes are moving the same control means "stop", not "hide" — hiding
    // would leave the transfer running and the cache file growing.
    if (activeDownload.status === "downloading") {
      cancelDownload(activeDownload.id);
    } else {
      dismissDownload(activeDownload.id);
    }
  }, [activeDownload, cancelDownload, dismissDownload]);

  const handleOpen = useCallback(() => {
    if (activeDownload) {
      void openDownload(activeDownload.id);
    }
  }, [activeDownload, openDownload]);

  const handleSave = useCallback(() => {
    if (activeDownload) {
      void saveDownload(activeDownload.id);
    }
  }, [activeDownload, saveDownload]);

  // Safe-area inset is measured geometry, not a theme value.
  const containerStyle = useMemo(
    () => [styles.container, inlineUnistylesStyle({ bottom: insets.bottom + SPACING_ABOVE_INSET })],
    [insets.bottom],
  );

  if (!activeDownload) {
    return null;
  }

  return (
    <View style={containerStyle} pointerEvents="box-none">
      <View style={styles.toast}>
        {isDownloading ? <ThemedSpinner size="small" /> : null}
        {activeDownload.status === "complete" ? <ThemedCheck size={18} /> : null}
        {!isDownloading && activeDownload.status !== "complete" ? (
          <ThemedXCircle size={18} />
        ) : null}
        <View style={styles.textContainer}>
          <Text style={styles.fileName} numberOfLines={1}>
            {activeDownload.fileName}
          </Text>
          <Text style={styles.status}>{getDownloadStatusText(activeDownload, t)}</Text>
          {activeDownload.actionMessage ? (
            <Text style={styles.actionMessage} numberOfLines={2}>
              {activeDownload.actionMessage}
            </Text>
          ) : null}
          {isDownloading && activeDownload.progress && (
            <View style={styles.progressBar}>
              <ProgressFill percent={activeDownload.progress.percent} />
            </View>
          )}
          {waitsForUser ? (
            <View style={styles.actionsRow}>
              <Pressable onPress={handleOpen} hitSlop={8} style={styles.actionButton}>
                <Text style={styles.actionLabel}>{t("downloads.open")}</Text>
              </Pressable>
              <Pressable onPress={handleSave} hitSlop={8} style={styles.actionButton}>
                <Text style={styles.actionLabel}>{t("downloads.save")}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
        <Pressable
          onPress={handleDismiss}
          hitSlop={8}
          style={styles.dismiss}
          accessibilityLabel={isDownloading ? t("downloads.cancel") : undefined}
        >
          <ThemedX size={16} />
        </Pressable>
      </View>
    </View>
  );
}

const SPACING_ABOVE_INSET = 16;

function ProgressFill({ percent }: { percent: number }) {
  const width: `${number}%` = `${Math.round(percent * 100)}%`;
  const fillStyle = useMemo(() => [styles.progressFill, inlineUnistylesStyle({ width })], [width]);
  return <View style={fillStyle} />;
}

const styles = StyleSheet.create((theme) => ({
  container: {
    position: "absolute",
    left: theme.spacing[4],
    right: theme.spacing[4],
    zIndex: 1000,
  },
  toast: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    ...theme.shadow.md,
  },
  textContainer: {
    flex: 1,
    gap: theme.spacing[1],
  },
  fileName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  progressBar: {
    height: 3,
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.full,
    marginTop: theme.spacing[1],
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    backgroundColor: theme.colors.primary,
    borderRadius: theme.borderRadius.full,
  },
  dismiss: {
    padding: theme.spacing[1],
  },
  actionsRow: {
    flexDirection: "row",
    gap: theme.spacing[4],
    marginTop: theme.spacing[1],
  },
  actionButton: {
    paddingVertical: theme.spacing[1],
    paddingRight: theme.spacing[2],
  },
  actionLabel: {
    color: theme.colors.primary,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  actionMessage: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
