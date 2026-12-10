import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = { title: { absolute: '我的養本簿' } };
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#255241',
};

/** 病患端（LINE 內開啟）：手機版面，桌機上置中成手機寬度 */
export default function PatientLayout({ children }: { children: ReactNode }) {
  return <div className="mx-auto min-h-dvh max-w-md bg-paper">{children}</div>;
}
