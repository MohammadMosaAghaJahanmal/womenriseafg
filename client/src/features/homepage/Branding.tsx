import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePreferences } from '../../preferences';
import { fileUrl } from '../courses/student/api';
import { useOnlineStatus } from '../offline/online';
import { loadBranding, type Branding } from './api';
import './branding.css';

const defaultFavicon = '/favicon.svg';
const defaultLogo = '/icons/womenriseafg-mark.webp';
const defaultBranding: Branding = { name: 'womenriseafg', logoId: null, faviconId: null, translations: [] };
const BrandingContext = createContext<{ branding: Branding; refresh: () => void }>({
  branding: defaultBranding, refresh: () => undefined,
});

export function BrandingProvider({ children }: { children: ReactNode }) {
  const [branding, setBranding] = useState(defaultBranding);
  const { setDefaultTheme } = usePreferences();
  const [revision, setRevision] = useState(0);
  const online = useOnlineStatus();
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    void loadBranding(controller.signal).then(value => {
      if (!controller.signal.aborted) setBranding(value);
    }, () => undefined);
    return () => controller.abort();
  }, [revision, online]);
  useEffect(() => {
    const setting = branding.defaultTheme;
    setDefaultTheme(setting === 'light' || setting === 'dark' ? setting : 'system');
  }, [branding.defaultTheme, setDefaultTheme]);
  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    if (!icon) return;
    icon.href = online && branding.faviconId ? fileUrl(branding.faviconId) : defaultFavicon;
    if (online && branding.faviconId) icon.removeAttribute('type');
    else icon.type = 'image/svg+xml';
  }, [branding.faviconId, online]);
  return <BrandingContext.Provider value={{ branding, refresh }}>{children}</BrandingContext.Provider>;
}

export function useBranding() {
  return useContext(BrandingContext);
}

export function BrandLogo({ id }: { id: string | null }) {
  const online = useOnlineStatus();
  const src = online && id ? fileUrl(id) : defaultLogo;
  return <img key={src} src={src} className="site-brand-image" alt="" width="38" height="38" decoding="async"
    onError={event => {
      const image = event.currentTarget;
      if (image.getAttribute('src') !== defaultLogo) image.src = defaultLogo;
    }} />;
}

export function brandCopy(branding: Branding, locale: string, field: 'slogan' | 'mission') {
  return branding.translations.find(copy => copy.locale === locale)?.[field]?.trim() ?? '';
}
