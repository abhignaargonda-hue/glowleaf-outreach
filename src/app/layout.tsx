import type { ReactNode } from "react";

export const metadata = { title: "Glowleaf Creator Outreach" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0, padding: "1.5rem", background: "#fafaf7", color: "#1d1d1b" }}>
        {children}
      </body>
    </html>
  );
}
