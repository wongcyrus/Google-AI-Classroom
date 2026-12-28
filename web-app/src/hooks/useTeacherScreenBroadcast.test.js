import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useTeacherScreenBroadcast from './useTeacherScreenBroadcast';

vi.mock('../firebase-config', () => ({
  db: {},
  storage: {},
}));

let docListeners = new Map();
let collectionListeners = new Map();

const mockSetDoc = vi.fn(() => Promise.resolve());
const mockDeleteDoc = vi.fn(() => Promise.resolve());
const mockUploadBytes = vi.fn(() => Promise.resolve({ ref: { fullPath: 'broadcasts/CLASS_TEST/slide.jpg' } }));
const mockGetDownloadURL = vi.fn((storageRef) =>
  Promise.resolve(`https://firebasestorage.googleapis.com/v0/b/mock/o/${encodeURIComponent(storageRef.path)}?alt=media&token=tok123`)
);
const mockDeleteObject = vi.fn(() => Promise.resolve());

vi.mock('firebase/storage', () => ({
  ref: vi.fn((storage, path) => ({ path })),
  uploadBytes: (...args) => mockUploadBytes(...args),
  getDownloadURL: (...args) => mockGetDownloadURL(...args),
  deleteObject: (...args) => mockDeleteObject(...args),
}));

vi.mock('firebase/firestore', () => ({
  doc: vi.fn((db, path) => ({ path, isCollection: false })),
  collection: vi.fn((db, path) => ({ path, isCollection: true })),
  setDoc: (...args) => mockSetDoc(...args),
  deleteDoc: (...args) => mockDeleteDoc(...args),
  serverTimestamp: vi.fn(() => 'MOCK_TIMESTAMP'),
  onSnapshot: vi.fn((targetRef, cb) => {
    const path = targetRef.path;
    if (targetRef.isCollection) {
      collectionListeners.set(path, cb);
    } else {
      docListeners.set(path, cb);
    }
    return vi.fn(() => {
      docListeners.delete(path);
      collectionListeners.delete(path);
    });
  }),
}));

describe('useTeacherScreenBroadcast Hook', () => {
  let mockTracks;

  beforeEach(() => {
    vi.clearAllMocks();
    docListeners.clear();
    collectionListeners.clear();

    mockTracks = [
      { id: 'track_screen', kind: 'video', readyState: 'live', stop: vi.fn() },
    ];

    function MockMediaStream(tracks = mockTracks) {
      const internalTracks = [...tracks];
      return {
        addTrack: vi.fn((t) => internalTracks.push(t)),
        getTracks: vi.fn().mockReturnValue(internalTracks),
        getVideoTracks: vi.fn().mockReturnValue(internalTracks.filter((t) => t.kind === 'video')),
        getAudioTracks: vi.fn().mockReturnValue(internalTracks.filter((t) => t.kind === 'audio')),
      };
    }

    global.MediaStream = MockMediaStream;

    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn().mockReturnValue({ data: new Uint8ClampedArray(32 * 18 * 4) }),
    });
    HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue('data:image/jpeg;base64,mockframe123');
    HTMLCanvasElement.prototype.toBlob = vi.fn((cb) => {
      cb(new Blob(['mockjpeg123'], { type: 'image/jpeg' }));
    });
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue();
    HTMLMediaElement.prototype.pause = vi.fn();
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { value: 1280, configurable: true });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { value: 720, configurable: true });

    navigator.mediaDevices = {
      getDisplayMedia: vi.fn().mockResolvedValue(MockMediaStream(mockTracks)),
    };
  });

  it('teacher initiates broadcast, uploads static JPEG to Storage, writes timestamped frameUrl to session (no liveFrame writes), and cleans up Storage on stop', async () => {
    const { result } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_TEST',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@test.com',
      })
    );

    expect(result.current.isBroadcasting).toBe(false);

    await act(async () => {
      await result.current.startBroadcast();
    });

    expect(result.current.isBroadcasting).toBe(true);
    expect(result.current.broadcastMode).toBe('static_url');

    expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({
          displaySurface: 'monitor',
          frameRate: expect.objectContaining({ ideal: 10, max: 15 }),
        }),
        audio: false,
      })
    );

    expect(mockUploadBytes).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringMatching(/^broadcasts\/CLASS_TEST\/slide_\d+_[a-z0-9]{16}\.jpg$/) }),
      expect.anything(),
      expect.objectContaining({ contentType: 'image/jpeg', cacheControl: 'private, max-age=3600' })
    );

    const firstUploadPath = mockUploadBytes.mock.calls[0][0].path;

    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_TEST/screenBroadcast/session' }),
      expect.objectContaining({
        isBroadcasting: true,
        broadcastMode: 'static_url',
        resolution: '720p',
        frameStoragePath: firstUploadPath,
        frameUrl: expect.stringMatching(/^https:\/\/firebasestorage\.googleapis\.com\/.*&t=\d+$/),
        frameUpdatedAt: expect.any(Number),
      }),
      { merge: true }
    );

    // Ensure Base64 frames are NOT written to screenBroadcast/liveFrame during broadcast
    const liveFrameWritesWhileActive = mockSetDoc.mock.calls.filter(
      ([docRef, payload]) => docRef.path === 'classes/CLASS_TEST/screenBroadcast/liveFrame' && payload?.frameData
    );
    expect(liveFrameWritesWhileActive).toHaveLength(0);

    // Simulate student joining collection listener
    const colCb = collectionListeners.get('classes/CLASS_TEST/screenBroadcastViewers');
    expect(colCb).toBeDefined();

    await act(async () => {
      colCb({
        forEach: (fn) => {
          fn({
            id: 'student_456',
            data: () => ({
              studentEmail: 's456@test.com',
              status: 'watching',
              joinedAt: 'MOCK_TIMESTAMP',
            }),
          });
        },
      });
    });

    expect(result.current.viewers).toHaveLength(1);
    expect(result.current.viewers[0].studentUid).toBe('student_456');
    expect(result.current.viewers[0].connectionState).toBe('connected');

    // Stop broadcast deletes Storage slide and clears session frame fields
    await act(async () => {
      await result.current.stopBroadcast();
    });

    expect(result.current.isBroadcasting).toBe(false);
    expect(result.current.viewers).toHaveLength(0);
    expect(mockDeleteObject).toHaveBeenCalledWith(
      expect.objectContaining({ path: firstUploadPath })
    );

    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_TEST/screenBroadcast/session' }),
      expect.objectContaining({
        isBroadcasting: false,
        frameUrl: null,
        frameStoragePath: null,
        frameUpdatedAt: null,
      }),
      { merge: true }
    );
  });

  it('handles getDisplayMedia error and cleans up broadcast state', async () => {
    navigator.mediaDevices.getDisplayMedia = vi.fn().mockRejectedValueOnce(new Error('Permission denied'));

    const { result } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_TEST',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@school.edu',
      })
    );

    await act(async () => {
      await result.current.startBroadcast();
    });

    expect(result.current.isBroadcasting).toBe(false);
    expect(result.current.error).toBe('Permission denied');
  });

  it('cleans up broadcast when unmounted', async () => {
    const { result, unmount } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_TEST',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@test.com',
      })
    );

    await act(async () => {
      await result.current.startBroadcast();
    });

    expect(result.current.isBroadcasting).toBe(true);

    await act(async () => {
      unmount();
    });

    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_TEST/screenBroadcast/session' }),
      expect.objectContaining({ isBroadcasting: false }),
      { merge: true }
    );
  });

  it('uses inline Web Worker ticker when Worker and Blob are available', async () => {
    let workerInstance = null;
    const mockPostMessage = vi.fn();
    const mockTerminate = vi.fn();

    class MockWorker {
      constructor(url) {
        this.url = url;
        this.postMessage = mockPostMessage;
        this.terminate = mockTerminate;
        workerInstance = this;
      }
    }

    const originalWorker = window.Worker;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    window.Worker = MockWorker;
    URL.createObjectURL = vi.fn().mockReturnValue('blob:mock-worker-url');
    URL.revokeObjectURL = vi.fn();

    try {
      const { result } = renderHook(() =>
        useTeacherScreenBroadcast({
          classId: 'CLASS_WORKER',
          teacherUid: 'teacher_123',
          teacherEmail: 'teacher@test.com',
        })
      );

      await act(async () => {
        await result.current.startBroadcast();
      });

      expect(result.current.isBroadcasting).toBe(true);
      expect(mockPostMessage).toHaveBeenCalledWith({ action: 'start', interval: 3000 });
      expect(workerInstance).not.toBeNull();

      // Simulate a tick from background worker
      await act(async () => {
        workerInstance.onmessage({ data: 'tick' });
      });

      // Stop broadcast terminates worker and revokes blob url
      await act(async () => {
        await result.current.stopBroadcast();
      });

      expect(mockPostMessage).toHaveBeenCalledWith({ action: 'stop' });
      expect(mockTerminate).toHaveBeenCalled();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-worker-url');
    } finally {
      window.Worker = originalWorker;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('uses hardware ImageCapture API directly when available on window', async () => {
    const mockGrabFrame = vi.fn().mockResolvedValue({
      width: 1280,
      height: 720,
    });

    class MockImageCapture {
      constructor(track) {
        this.track = track;
        this.grabFrame = mockGrabFrame;
      }
    }

    const originalImageCapture = window.ImageCapture;
    window.ImageCapture = MockImageCapture;

    try {
      const { result } = renderHook(() =>
        useTeacherScreenBroadcast({
          classId: 'CLASS_IC',
          teacherUid: 'teacher_123',
          teacherEmail: 'teacher@test.com',
        })
      );

      await act(async () => {
        await result.current.startBroadcast();
      });

      expect(result.current.isBroadcasting).toBe(true);
      expect(mockGrabFrame).toHaveBeenCalled();

      await act(async () => {
        await result.current.stopBroadcast();
      });
    } finally {
      window.ImageCapture = originalImageCapture;
    }
  });

  it('allows teacher to configure resolution and framerate interval dynamically', async () => {
    const { result } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_RES_TEST',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@test.com',
      })
    );

    // Initial default is 720p and 3000ms
    expect(result.current.broadcastResolution).toBe('720p');
    expect(result.current.broadcastInterval).toBe(3000);

    // Change resolution to native and interval to 1000ms
    act(() => {
      result.current.setBroadcastResolution('native');
      result.current.setBroadcastInterval(1000);
    });

    expect(result.current.broadcastResolution).toBe('native');
    expect(result.current.broadcastInterval).toBe(1000);
    expect(localStorage.getItem('gemini_teacher_broadcast_resolution')).toBe('native');
    expect(localStorage.getItem('gemini_teacher_broadcast_interval')).toBe('1000');

    // Start broadcast with custom options
    await act(async () => {
      await result.current.startBroadcast({ resolution: '720p', interval: 2000 });
    });

    expect(result.current.isBroadcasting).toBe(true);
    expect(result.current.broadcastResolution).toBe('720p');
    expect(result.current.broadcastInterval).toBe(2000);

    expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({
          displaySurface: 'monitor',
          frameRate: expect.objectContaining({ ideal: 10, max: 15 }),
        }),
      })
    );

    await act(async () => {
      await result.current.stopBroadcast();
    });
  });

  it('supports public presentation broadcast with 4-digit PIN and cleans up on stop', async () => {
    const { result } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_PUBLIC_TEST',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@test.com',
      })
    );

    expect(result.current.isPublicBroadcast).toBe(false);
    expect(result.current.publicPin).toBeNull();

    await act(async () => {
      await result.current.startBroadcast({
        isPublic: true,
        publicPin: '9988',
      });
    });

    expect(result.current.isBroadcasting).toBe(true);
    expect(result.current.isPublicBroadcast).toBe(true);
    expect(result.current.publicPin).toBe('9988');

    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_PUBLIC_TEST/screenBroadcast/session' }),
      expect.objectContaining({
        isBroadcasting: true,
        isPublic: true,
        savedIsPublic: false,
      }),
      { merge: true }
    );
    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_PUBLIC_TEST/screenBroadcastSecrets/pin' }),
      expect.objectContaining({
        publicPin: '9988',
      }),
      { merge: true }
    );

    await act(async () => {
      await result.current.stopBroadcast();
    });

    expect(result.current.isBroadcasting).toBe(false);
    expect(result.current.isPublicBroadcast).toBe(false);
    expect(result.current.publicPin).toBeNull();

    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_PUBLIC_TEST/screenBroadcast/session' }),
      expect.objectContaining({
        isBroadcasting: false,
        isPublic: false,
        savedIsPublic: false,
      }),
      { merge: true }
    );
    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_PUBLIC_TEST/screenBroadcastSecrets/pin' }),
      expect.objectContaining({
        publicPin: null,
      }),
      { merge: true }
    );
  });

  it('saves pre-configured public PIN strictly to teacher-only secret doc and hydrates it across computers', async () => {
    const { result } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_CROSS_DEVICE',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@test.com',
      })
    );

    // 1. Pre-configure PIN before session starts
    await act(async () => {
      await result.current.configurePublicAccess({
        isPublic: true,
        publicPin: '4829',
      });
    });

    expect(result.current.isPublicBroadcast).toBe(true);
    expect(result.current.publicPin).toBe('4829');
    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_CROSS_DEVICE/screenBroadcast/session' }),
      expect.objectContaining({
        isPublic: true,
        savedIsPublic: false,
      }),
      { merge: true }
    );
    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'classes/CLASS_CROSS_DEVICE/screenBroadcastSecrets/pin' }),
      expect.objectContaining({
        publicPin: '4829',
      }),
      { merge: true }
    );

    // 2. Simulate opening on a second computer where Firestore DB returns session + teacher-only secret doc
    const { result: secondPcResult } = renderHook(() =>
      useTeacherScreenBroadcast({
        classId: 'CLASS_SECOND_PC',
        teacherUid: 'teacher_123',
        teacherEmail: 'teacher@test.com',
      })
    );

    const sessionListener = docListeners.get('classes/CLASS_SECOND_PC/screenBroadcast/session');
    const secretListener = docListeners.get('classes/CLASS_SECOND_PC/screenBroadcastSecrets/pin');
    expect(sessionListener).toBeDefined();
    expect(secretListener).toBeDefined();

    await act(async () => {
      sessionListener({
        exists: () => true,
        data: () => ({
          isPublic: true,
        }),
      });
      secretListener({
        exists: () => true,
        data: () => ({
          publicPin: '7744',
        }),
      });
    });

    expect(secondPcResult.current.isPublicBroadcast).toBe(true);
    expect(secondPcResult.current.publicPin).toBe('7744');
  });

  it('skips redundant uploads on static slides (no 2s heartbeat) while still recovering grabFrame hangs and supporting pushFrameNow', async () => {
    vi.useFakeTimers();
    let grabCallCount = 0;
    class HangingImageCapture {
      constructor(track) {
        this.track = track;
      }
      grabFrame() {
        grabCallCount += 1;
        if (grabCallCount === 1) {
          return Promise.resolve({ width: 1280, height: 720, close: vi.fn() });
        }
        // Simulate Chromium grabFrame() hanging forever on static desktop
        return new Promise(() => {});
      }
    }

    const originalImageCapture = window.ImageCapture;
    window.ImageCapture = HangingImageCapture;

    try {
      const { result } = renderHook(() =>
        useTeacherScreenBroadcast({
          classId: 'CLASS_HANG_TEST',
          teacherUid: 'teacher_123',
          teacherEmail: 'teacher@test.com',
        })
      );

      await act(async () => {
        await result.current.startBroadcast({ interval: 3000 });
      });

      expect(result.current.isBroadcasting).toBe(true);
      expect(result.current.frameStats.emittedFrames).toBe(1);

      // Advance 10s on static slide: grabFrame timeout recovers to offscreenVideo check,
      // pixel delta is 0 -> ZERO extra uploads should occur
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000);
      });

      expect(result.current.frameStats.emittedFrames).toBe(1);
      expect(mockUploadBytes).toHaveBeenCalledTimes(1);

      // Manual pushFrameNow() forces a fresh slide upload immediately (advance fake clock past 1s grabFrame timeout)
      await act(async () => {
        const pushPromise = result.current.pushFrameNow();
        await vi.advanceTimersByTimeAsync(1500);
        await pushPromise;
      });

      expect(result.current.frameStats.emittedFrames).toBe(2);
      expect(mockUploadBytes).toHaveBeenCalledTimes(2);

      const firstSlidePath = mockUploadBytes.mock.calls[0][0].path;
      const secondSlidePath = mockUploadBytes.mock.calls[1][0].path;
      expect(firstSlidePath).toMatch(/^broadcasts\/CLASS_HANG_TEST\/slide_\d+_[a-z0-9]{16}\.jpg$/);
      expect(secondSlidePath).toMatch(/^broadcasts\/CLASS_HANG_TEST\/slide_\d+_[a-z0-9]{16}\.jpg$/);
      expect(secondSlidePath).not.toBe(firstSlidePath);
      // Pushing Slide 2 immediately expires Slide 1 from Storage
      expect(mockDeleteObject).toHaveBeenCalledWith(
        expect.objectContaining({ path: firstSlidePath })
      );

      await act(async () => {
        await result.current.stopBroadcast();
      });

      expect(mockDeleteObject).toHaveBeenCalledWith(
        expect.objectContaining({ path: secondSlidePath })
      );
    } finally {
      window.ImageCapture = originalImageCapture;
      vi.useRealTimers();
    }
  });

  it('covers canvas toDataURL fallback when toBlob returns null and updates Firestore when setBroadcastResolution is called while active', async () => {
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = vi.fn((cb) => cb(null));

    try {
      const { result } = renderHook(() =>
        useTeacherScreenBroadcast({
          classId: 'CLASS_FALLBACK_BLOB',
          teacherUid: 'teacher_123',
          teacherEmail: 'teacher@test.com',
        })
      );

      await act(async () => {
        await result.current.startBroadcast({ resolution: '480p', interval: 1500 });
      });

      expect(result.current.isBroadcasting).toBe(true);
      expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalled();

      // Dynamically change resolution while broadcasting -> updates session doc and triggers immediate capture
      await act(async () => {
        await result.current.setBroadcastResolution('1080p');
      });

      expect(mockSetDoc).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'classes/CLASS_FALLBACK_BLOB/screenBroadcast/session' }),
        expect.objectContaining({ resolution: '1080p' }),
        { merge: true }
      );

      await act(async () => {
        await result.current.stopBroadcast();
      });
    } finally {
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }
  });
});

