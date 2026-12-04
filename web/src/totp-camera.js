import jsQR from 'jsqr';

export function watchQr(video, onCode) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const scan = setInterval(() => {
    if (!video.videoWidth || video.readyState < 2) return;
    const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const frame = context.getImageData(0, 0, canvas.width, canvas.height);
    const result = jsQR(frame.data, frame.width, frame.height);
    if (result) onCode(result.data);
  }, 140);
  return () => {
    clearInterval(scan);
    canvas.width = canvas.height = 0;
  };
}
