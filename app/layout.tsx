import type { Metadata, Viewport } from "next";
import "./globals.css";
import { AuthProvider } from "@/services/auth-context";
import { AppShell } from "@/components/AppShell";
import { TabNavigation } from "@/components/TabNavigation";
import { KeyDebug } from "@/components/KeyDebug";
import { INNER_SCROLL_BOOT } from "@/lib/ui/inner-scroll";

export const metadata: Metadata = {
  title: "WalletQuantso",
  description: "Sistema de controle financeiro pessoal.",
  manifest: "/manifest.webmanifest",
  // Ícone da tela de início (iPhone/iPad/Android): a logomarca Quantso.
  icons: {
    icon: [{ url: "/icon-192.png", sizes: "192x192", type: "image/png" }],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    title: "Wallet",
    statusBarStyle: "black-translucent",
  },
};

// No app da tela de início do iPhone/iPad a página vai até o topo real da
// tela (por baixo da barra de status); as barras do app cobrem essa área.
export const viewport: Viewport = {
  viewportFit: "cover",
  themeColor: "#0a0b0d",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: o script abaixo pode pôr a classe do modo de
    // rolagem interna no <html> antes de o React assumir a página.
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        {/* Rolagem interna (teste do iPad, em Configurações): liga antes de pintar. */}
        <script dangerouslySetInnerHTML={{ __html: INNER_SCROLL_BOOT }} />
      </head>
      <body>
        {/* Tab / Shift+Tab entre os campos em qualquer tela (inclusive no iPad). */}
        <TabNavigation />
        {/* Teste do teclado: liga tocando na versão, no rodapé do menu. */}
        <KeyDebug />
        <AuthProvider>
          <AppShell>{children}</AppShell>
        </AuthProvider>
      </body>
    </html>
  );
}
