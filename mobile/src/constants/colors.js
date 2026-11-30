/**
 * SINGLE SOURCE OF TRUTH FOR MOBILE DESIGN TOKENS
 * 
 * Edit colors ONLY in this file to update the entire mobile app!
 * Both Tailwind (className) and TypeScript (ThemeConfig) read from here.
 * 
 * The 60-30-10 System (Xiaomi-Inspired):
 * - 60% Crisp White (#FFFFFF cards on #F6F6F7 canvas)
 * - 30% Charcoal (#4D4D4D structural anchors, secondary ink & contrast)
 * - 10% Xiaomi Orange (#FF6700): Brand primary CTAs, active pills, highlights
 */
const content = {
  primary: "#1F1F1F",         // Deep ink headings and body
  secondary: "#4D4D4D",       // Charcoal subtitles and metadata
  muted: "#8C8C8C",           // Neutral gray placeholder and disabled text
  inverse: "#FFFFFF",         // Text on dark/primary surfaces
};

const Colors = {
  brand: {
    primary: "#FF6700",         // 10% Xiaomi Orange
    primaryLight: "#FFF3EB",    // Soft orange glaze
    primaryDark: "#D95500",     // Deep orange for pressed states
    onPrimary: "#FFFFFF",       // Text on primary buttons
  },
  surface: {
    background: "#F6F6F7",      // 60% Crisp Light Canvas
    card: "#FFFFFF",            // Clean white card surface
    border: "#E5E5E7",          // Crisp neutral border
    muted: "#ECECEF",           // Inset container surface
    elevated: "#FFFFFF",        // Modals and bottom sheets
  },
  content: content,
  text: content,                // Backward-compatible alias for ThemeConfig.text.*
  accent: {
    sunshine: "#4D4D4D",        // 30% Charcoal contrast accent
    sunshineLight: "#F4F4F5",   // Soft charcoal tint
    sunshineDark: "#2E2E2E",    // Deep charcoal text / border
    sunshineForeground: "#FFFFFF", // Crisp white text on charcoal
  },
  status: {
    success: "#10B981",         // Emerald-500: Checked in, approved, paid
    successLight: "#ECFDF5",
    warning: "#F59E0B",         // Warm Amber: Attention & pending alerts
    warningLight: "#FFFBEB",
    danger: "#EF4444",          // Rose-500: Absent, rejected, punch out
    dangerLight: "#FEF2F2",
    info: "#FF6700",            // Xiaomi Orange: Announcements, notices
    infoLight: "#FFF3EB",
  },
  tabBar: {
    background: "rgba(255, 255, 255, 0.96)",
    border: "#E5E5E7",
    activeTint: "#FF6700",
    activeBackground: "#FFF3EB",
    inactiveTint: "#4D4D4D",
  },
};

module.exports = Colors;
