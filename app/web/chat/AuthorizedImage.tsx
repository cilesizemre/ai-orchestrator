import { useEffect, useState, type ComponentProps } from 'react';
import { apiFetch } from '../state/serverAuth.js';

type LoadedImage = { src: string; objectUrl: string } | { src: string; failed: true };

async function fetchImageBlob(src: string, signal: AbortSignal): Promise<Blob> {
  const response = await apiFetch(src, { signal });
  if (!response.ok) {
    throw new Error(`Could not load image (${response.status})`);
  }
  return response.blob();
}

function useAuthorizedObjectUrl(src: string): LoadedImage | null {
  const [loaded, setLoaded] = useState<LoadedImage | null>(null);

  useEffect(() => {
    if (!src) {
      return undefined;
    }
    const controller = new AbortController();
    let objectUrl: string | null = null;
    void fetchImageBlob(src, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) {
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ src, objectUrl });
      },
      () => {
        if (!controller.signal.aborted) {
          setLoaded({ src, failed: true });
        }
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [src]);

  return loaded?.src === src ? loaded : null;
}

export type AuthorizedImageProps = Omit<ComponentProps<'img'>, 'src'> & { src: string };

export function AuthorizedImage({ src, alt, ...imageProps }: AuthorizedImageProps) {
  const loaded = useAuthorizedObjectUrl(src);
  if (loaded && 'failed' in loaded) {
    return <span data-testid="image-load-failed">{alt}</span>;
  }
  return <img {...imageProps} src={loaded?.objectUrl} alt={alt} />;
}
