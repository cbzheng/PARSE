import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PARSE — Progressive Agent Work Representation for Sensemaking",
  description:
    "Follow long-horizon AI agent work through versioned Outcomes and Rationales, their relationships, and the evidence behind them.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
