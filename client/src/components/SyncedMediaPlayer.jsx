import React, { useEffect, useRef, useState, useCallback } from 'react';
import { RefreshCw, X, Play, Pause, Globe, AlertCircle, Volume2 } from 'lucide-react';

// Shared promise so multiple mounts never inject duplicate YouTube IFrame API script tags
let youtubeApiPromise = null;

function loadYouTubeIframeApi() {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Window unavailable'));
  }
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (youtubeApiPromise) {
    return youtubeApiPromise;
  }

  youtubeApiPromise = new Promise((resolve, reject) => {
    const existingScript = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    const previousReady = window.onYouTubeIframeAPIReady;

    const timeout = setTimeout(() => {
      reject(new Error('Timed out loading YouTube player API'));
    }, 15000);

    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      if (typeof previousReady === 'function') {
        try {
          previousReady();
        } catch {
          // Ignore prior handler errors
        }
      }
      resolve(window.YT);
    };

    if (!existingScript) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        clearTimeout(timeout);
        youtubeApiPromise = null;
        reject(new Error('Failed to load YouTube IFrame API'));
      };
      document.head.appendChild(script);
    }
  });

  return youtubeApiPromise;
}

// Estimates true playback position when media was last reported playing at updatedAt
function computeTargetTime(state) {
  if (!state) return 0;
  const base = typeof state.currentTime === 'number' && Number.isFinite(state.currentTime) ? state.currentTime : 0;
  if (!state.isPlaying || !state.updatedAt) return base;
  const rate = typeof state.playbackRate === 'number' && Number.isFinite(state.playbackRate) ? state.playbackRate : 1;
  const elapsedSec = Math.max(0, (Date.now() - state.updatedAt) / 1000);
  return base + elapsedSec * rate;
}

export default function SyncedMediaPlayer({
  syncedMedia,
  isHost,
  volume = 1,
  isMuted = false,
  onEmitSync,
  onStopMedia,
  onRequestResync,
  remoteSyncSignal
}) {
  const ytMountRef = useRef(null);
  const ytPlayerRef = useRef(null);
  const videoRef = useRef(null);

  const isHostRef = useRef(isHost);
  isHostRef.current = isHost;

  const syncedMediaRef = useRef(syncedMedia);
  syncedMediaRef.current = syncedMedia;

  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  const isMutedRef = useRef(isMuted);
  isMutedRef.current = isMuted;

  const onEmitSyncRef = useRef(onEmitSync);
  onEmitSyncRef.current = onEmitSync;

  const isApplyingRemoteRef = useRef(false);
  const lastObservedYtTimeRef = useRef(0);
  const autoplayCheckTimerRef = useRef(null);

  const [playerReady, setPlayerReady] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [autoplayPrompt, setAutoplayPrompt] = useState(false);
  const [isResyncing, setIsResyncing] = useState(false);

  const applyVolumeToActiveEngine = useCallback(() => {
    const vol = Math.max(0, Math.min(1, typeof volumeRef.current === 'number' ? volumeRef.current : 1));
    const muted = Boolean(isMutedRef.current) || vol <= 0.001;

    if (ytPlayerRef.current && typeof ytPlayerRef.current.setVolume === 'function') {
      try {
        ytPlayerRef.current.setVolume(Math.round(vol * 100));
        if (muted && typeof ytPlayerRef.current.mute === 'function') {
          ytPlayerRef.current.mute();
        } else if (!muted && typeof ytPlayerRef.current.unMute === 'function') {
          ytPlayerRef.current.unMute();
        }
      } catch {
        // Ignore transient YouTube bridge errors during teardown
      }
    }

    if (videoRef.current) {
      videoRef.current.volume = vol;
      videoRef.current.muted = muted;
    }
  }, []);

  // Keep YouTube / HTML5 audio levels aligned with Auto-Duck and global Mute
  useEffect(() => {
    applyVolumeToActiveEngine();
  }, [volume, isMuted, playerReady, applyVolumeToActiveEngine]);

  const applyRemoteState = useCallback(async (state) => {
    if (!state || isHostRef.current) return;

    const targetTime = computeTargetTime(state);
    const targetRate = typeof state.playbackRate === 'number' ? state.playbackRate : 1;
    const shouldPlay = Boolean(state.isPlaying);

    if (syncedMediaRef.current?.type === 'youtube') {
      const player = ytPlayerRef.current;
      if (!player || typeof player.getPlayerState !== 'function') return;

      isApplyingRemoteRef.current = true;
      try {
        if (typeof player.getPlaybackRate === 'function' && typeof player.setPlaybackRate === 'function') {
          if (Math.abs(player.getPlaybackRate() - targetRate) > 0.05) {
            player.setPlaybackRate(targetRate);
          }
        }
        const current = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
        if (Math.abs(current - targetTime) > 1.5 && typeof player.seekTo === 'function') {
          player.seekTo(targetTime, true);
        }

        if (shouldPlay && typeof player.playVideo === 'function') {
          player.playVideo();
          clearTimeout(autoplayCheckTimerRef.current);
          autoplayCheckTimerRef.current = setTimeout(() => {
            try {
              const ytState = ytPlayerRef.current?.getPlayerState?.();
              // -1 (unstarted) or 2 (paused) while host is playing indicates browser autoplay block
              if (syncedMediaRef.current?.isPlaying && (ytState === -1 || ytState === 2)) {
                setAutoplayPrompt(true);
              } else {
                setAutoplayPrompt(false);
              }
            } catch {
              // Ignore
            }
          }, 900);
        } else if (!shouldPlay && typeof player.pauseVideo === 'function') {
          setAutoplayPrompt(false);
          player.pauseVideo();
        }
      } catch {
        // Ignore transient YouTube API exceptions
      } finally {
        setTimeout(() => {
          isApplyingRemoteRef.current = false;
        }, 350);
      }
      return;
    }

    const videoEl = videoRef.current;
    if (!videoEl) return;

    isApplyingRemoteRef.current = true;
    try {
      if (Math.abs(videoEl.playbackRate - targetRate) > 0.05) {
        videoEl.playbackRate = targetRate;
      }
      if (Number.isFinite(targetTime) && Math.abs(videoEl.currentTime - targetTime) > 1.5) {
        videoEl.currentTime = targetTime;
      }
      if (shouldPlay) {
        try {
          await videoEl.play();
          setAutoplayPrompt(false);
        } catch {
          setAutoplayPrompt(true);
        }
      } else {
        setAutoplayPrompt(false);
        videoEl.pause();
      }
    } finally {
      setTimeout(() => {
        isApplyingRemoteRef.current = false;
      }, 250);
    }
  }, []);

  // Initialize / destroy YouTube player whenever videoId or host role changes
  useEffect(() => {
    if (!syncedMedia?.active || syncedMedia.type !== 'youtube' || !syncedMedia.videoId) {
      return;
    }

    let cancelled = false;
    setPlayerReady(false);
    setMediaError('');
    setAutoplayPrompt(false);

    loadYouTubeIframeApi()
      .then((YT) => {
        if (cancelled || !ytMountRef.current) return;

        // Destroy any stale instance cleanly before creating a new player
        if (ytPlayerRef.current && typeof ytPlayerRef.current.destroy === 'function') {
          try {
            ytPlayerRef.current.destroy();
          } catch {
            // Ignore
          }
          ytPlayerRef.current = null;
        }

        const mountEl = document.createElement('div');
        mountEl.className = 'w-full h-full';
        ytMountRef.current.innerHTML = '';
        ytMountRef.current.appendChild(mountEl);

        ytPlayerRef.current = new YT.Player(mountEl, {
          width: '100%',
          height: '100%',
          videoId: syncedMedia.videoId,
          playerVars: {
            autoplay: 0,
            controls: isHostRef.current ? 1 : 0,
            disablekb: isHostRef.current ? 0 : 1,
            modestbranding: 1,
            rel: 0,
            playsinline: 1,
            origin: window.location.origin
          },
          events: {
            onReady: (event) => {
              if (cancelled) return;
              setPlayerReady(true);
              applyVolumeToActiveEngine();

              const initial = syncedMediaRef.current;
              const startSec = computeTargetTime(initial);
              if (startSec > 1 && typeof event.target.seekTo === 'function') {
                event.target.seekTo(startSec, true);
              }
              if (initial?.isPlaying && !isHostRef.current) {
                applyRemoteState(initial);
              } else if (initial?.isPlaying && isHostRef.current) {
                event.target.playVideo();
              }
            },
            onStateChange: (event) => {
              if (cancelled || isApplyingRemoteRef.current) return;
              const YTState = window.YT?.PlayerState;
              if (!YTState) return;

              if (isHostRef.current) {
                const nowTime = typeof event.target.getCurrentTime === 'function' ? event.target.getCurrentTime() : 0;
                const rate = typeof event.target.getPlaybackRate === 'function' ? event.target.getPlaybackRate() : 1;
                lastObservedYtTimeRef.current = nowTime;

                if (event.data === YTState.PLAYING) {
                  onEmitSyncRef.current?.({ action: 'play', currentTime: nowTime, isPlaying: true, playbackRate: rate });
                } else if (event.data === YTState.PAUSED) {
                  onEmitSyncRef.current?.({ action: 'pause', currentTime: nowTime, isPlaying: false, playbackRate: rate });
                } else if (event.data === YTState.ENDED) {
                  onEmitSyncRef.current?.({ action: 'pause', currentTime: nowTime, isPlaying: false, playbackRate: rate });
                }
              } else if (event.data === YTState.PLAYING) {
                setAutoplayPrompt(false);
              }
            },
            onPlaybackRateChange: (event) => {
              if (cancelled || !isHostRef.current || isApplyingRemoteRef.current) return;
              const player = event.target;
              const nowTime = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
              const isPlaying = player.getPlayerState?.() === window.YT?.PlayerState?.PLAYING;
              onEmitSyncRef.current?.({
                action: 'rate',
                currentTime: nowTime,
                isPlaying,
                playbackRate: event.data
              });
            },
            onError: (event) => {
              if (cancelled) return;
              const code = event?.data;
              if (code === 101 || code === 150) {
                setMediaError('The uploader disabled embedding for this YouTube video. Try another video link or use Screen Share.');
              } else if (code === 100) {
                setMediaError('This YouTube video was not found or is private.');
              } else {
                setMediaError('Unable to load this YouTube video. Check the URL and try again.');
              }
            }
          }
        });
      })
      .catch((err) => {
        if (!cancelled) {
          setMediaError(err.message || 'Could not initialize YouTube player.');
        }
      });

    return () => {
      cancelled = true;
      clearTimeout(autoplayCheckTimerRef.current);
      if (ytPlayerRef.current && typeof ytPlayerRef.current.destroy === 'function') {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // Ignore
        }
      }
      ytPlayerRef.current = null;
      if (ytMountRef.current) {
        ytMountRef.current.innerHTML = '';
      }
    };
  }, [syncedMedia?.active, syncedMedia?.type, syncedMedia?.videoId, isHost, applyVolumeToActiveEngine, applyRemoteState]);

  // Host heartbeat: detects YouTube scrub-while-playing and keeps viewers drift-locked every 4s
  useEffect(() => {
    if (!syncedMedia?.active || !isHost) return;

    const interval = setInterval(() => {
      if (syncedMediaRef.current?.type === 'youtube') {
        const player = ytPlayerRef.current;
        const YTState = window.YT?.PlayerState;
        if (!player || !YTState || typeof player.getPlayerState !== 'function') return;

        const state = player.getPlayerState();
        const nowTime = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
        const rate = typeof player.getPlaybackRate === 'function' ? player.getPlaybackRate() : 1;
        const isPlaying = state === YTState.PLAYING;

        const jumped = Math.abs(nowTime - lastObservedYtTimeRef.current) > 4.8;
        lastObservedYtTimeRef.current = nowTime;

        if (isPlaying || jumped) {
          onEmitSyncRef.current?.({
            action: jumped ? 'seek' : 'heartbeat',
            currentTime: nowTime,
            isPlaying,
            playbackRate: rate
          });
        }
      } else if (videoRef.current) {
        const el = videoRef.current;
        if (!el.paused) {
          onEmitSyncRef.current?.({
            action: 'heartbeat',
            currentTime: el.currentTime,
            isPlaying: true,
            playbackRate: el.playbackRate
          });
        }
      }
    }, 3800);

    return () => clearInterval(interval);
  }, [syncedMedia?.active, syncedMedia?.type, isHost]);

  // Apply incoming host sync signals (play, pause, seek, heartbeat, manual resync)
  useEffect(() => {
    if (!remoteSyncSignal || !syncedMedia?.active || isHost) return;
    applyRemoteState(remoteSyncSignal);
  }, [remoteSyncSignal, syncedMedia?.active, isHost, applyRemoteState]);

  // Direct HTML5 <video> host handlers
  const handleHtml5HostEvent = (action, isPlayingOverride) => {
    if (!isHost || isApplyingRemoteRef.current || !videoRef.current) return;
    const el = videoRef.current;
    onEmitSyncRef.current?.({
      action,
      currentTime: el.currentTime || 0,
      isPlaying: typeof isPlayingOverride === 'boolean' ? isPlayingOverride : !el.paused,
      playbackRate: el.playbackRate || 1
    });
  };

  const handleManualUnlockPlay = async () => {
    setAutoplayPrompt(false);
    if (syncedMedia?.type === 'youtube' && ytPlayerRef.current) {
      try {
        applyVolumeToActiveEngine();
        ytPlayerRef.current.playVideo();
      } catch {
        // Ignore
      }
    } else if (videoRef.current) {
      try {
        applyVolumeToActiveEngine();
        await videoRef.current.play();
      } catch {
        // Last resort if browser insists on muted start
        videoRef.current.muted = true;
        await videoRef.current.play().catch(() => {});
      }
    }
    onRequestResync?.();
  };

  const handleResyncClick = async () => {
    setIsResyncing(true);
    try {
      await onRequestResync?.();
    } finally {
      setTimeout(() => setIsResyncing(false), 450);
    }
  };

  const handleHostTogglePlay = () => {
    if (!isHost) return;
    if (syncedMedia?.type === 'youtube' && ytPlayerRef.current) {
      const YTState = window.YT?.PlayerState;
      const playing = ytPlayerRef.current.getPlayerState?.() === YTState?.PLAYING;
      if (playing) {
        ytPlayerRef.current.pauseVideo();
      } else {
        ytPlayerRef.current.playVideo();
      }
    } else if (videoRef.current) {
      if (videoRef.current.paused) {
        videoRef.current.play().catch(() => {});
      } else {
        videoRef.current.pause();
      }
    }
  };

  return (
    <div className="relative w-full h-full flex items-center justify-center bg-black group">
      {/* Top Floating Synced Media Header (leaves top-right free for Theater/Fullscreen buttons) */}
      <div className="absolute top-3 left-3 right-24 z-20 flex flex-wrap items-center justify-between gap-2 pointer-events-none">
        <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-950/80 border border-white/10 backdrop-blur-md text-xs font-medium text-slate-200 pointer-events-auto shadow-lg">
          <Globe className="w-3.5 h-3.5 text-rose-400" />
          <span>{syncedMedia?.type === 'youtube' ? 'Synced YouTube' : 'Synced Video'}</span>
          <span className={`w-1.5 h-1.5 rounded-full ${syncedMedia?.isPlaying ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'}`} />
          <span className="text-[11px] text-slate-400">
            {syncedMedia?.isPlaying ? 'Playing' : 'Paused'}
          </span>
        </div>

        <div className="flex items-center gap-2 pointer-events-auto">
          {isHost ? (
            <>
              <button
                onClick={handleHostTogglePlay}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-950/85 hover:bg-slate-800 border border-white/10 text-xs font-medium text-white backdrop-blur-md transition-colors shadow-lg"
                title="Play / Pause for everyone"
              >
                {syncedMedia?.isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                <span className="hidden sm:inline">{syncedMedia?.isPlaying ? 'Pause All' : 'Play All'}</span>
              </button>
              <button
                onClick={onStopMedia}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-red-600/85 hover:bg-red-500 text-xs font-semibold text-white backdrop-blur-md transition-colors shadow-lg"
                title="Stop Synced Playback"
              >
                <X className="w-3.5 h-3.5" />
                <span>Stop Video</span>
              </button>
            </>
          ) : (
            <button
              onClick={handleResyncClick}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-950/85 hover:bg-indigo-600 border border-white/10 text-xs font-medium text-white backdrop-blur-md transition-colors shadow-lg"
              title="Re-align your timestamp with the host"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isResyncing ? 'animate-spin' : ''}`} />
              <span>Sync Now</span>
            </button>
          )}
        </div>
      </div>

      {/* Player Surface */}
      {syncedMedia?.type === 'youtube' ? (
        <div
          ref={ytMountRef}
          className={`w-full h-full ${isHost ? '' : 'pointer-events-none select-none'}`}
        />
      ) : (
        <video
          ref={videoRef}
          src={syncedMedia?.url || ''}
          controls={isHost}
          playsInline
          onLoadedMetadata={() => {
            setPlayerReady(true);
            applyVolumeToActiveEngine();
            const initial = syncedMediaRef.current;
            if (initial) {
              const target = computeTargetTime(initial);
              if (videoRef.current && target > 1) {
                videoRef.current.currentTime = target;
              }
              if (initial.isPlaying && !isHost) {
                applyRemoteState(initial);
              }
            }
          }}
          onPlay={() => handleHtml5HostEvent('play', true)}
          onPause={() => handleHtml5HostEvent('pause', false)}
          onSeeked={() => handleHtml5HostEvent('seek')}
          onRateChange={() => handleHtml5HostEvent('rate')}
          onError={() => {
            setMediaError('Could not play this direct video URL. Make sure it points to a browser-playable MP4/WebM stream and permits cross-origin playback.');
          }}
          className={`w-full h-full object-contain bg-black ${isHost ? '' : 'pointer-events-none'}`}
        />
      )}

      {/* Browser Autoplay Prompt for Audience */}
      {!isHost && autoplayPrompt && !mediaError && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-slate-950/65 backdrop-blur-xs">
          <button
            onClick={handleManualUnlockPlay}
            className="flex items-center gap-2.5 px-5 py-3 rounded-2xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold shadow-2xl border border-indigo-400/40 transition-transform hover:scale-105 cursor-pointer"
          >
            <Volume2 className="w-5 h-5" />
            <span>Tap to Join Synced Playback</span>
          </button>
        </div>
      )}

      {/* Error State Overlay */}
      {mediaError && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-slate-950/85 p-6 text-center">
          <div className="max-w-md rounded-2xl bg-slate-900 border border-red-500/30 p-5 shadow-2xl">
            <AlertCircle className="w-8 h-8 text-red-400 mx-auto mb-2.5" />
            <p className="text-sm text-slate-200 font-medium mb-3">{mediaError}</p>
            {isHost && (
              <button
                onClick={onStopMedia}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white transition-colors"
              >
                Close Synced Player
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
