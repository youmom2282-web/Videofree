/**
 * Semantic design tokens for the mobile app.
 *
 * These tokens mirror the naming conventions used in web artifacts (index.css)
 * so that multi-artifact projects share a cohesive visual identity.
 *
 * Replace the placeholder values below with values that match the project's
 * brand. If a sibling web artifact exists, read its index.css and convert the
 * HSL values to hex so both artifacts use the same palette.
 *
 * To add dark mode, add a `dark` key with the same token names.
 * The useColors() hook will automatically pick it up.
 */

const colors = {
  light: {
    // Legacy aliases (kept for backward compatibility)
    text: '#17212e',
    tint: '#e86c4f',

    // Core surfaces
    background: '#f5f2ec',
    foreground: '#17212e',

    // Cards / elevated surfaces
    card: '#ffffff',
    cardForeground: '#17212e',

    // Primary action color (buttons, links, active states)
    primary: '#e86c4f',
    primaryForeground: '#ffffff',

    // Secondary / less-emphasis interactive surfaces
    secondary: '#ece8e0',
    secondaryForeground: '#26313c',

    // Muted / subdued elements (dividers, timestamps, placeholders)
    muted: '#eeebe5',
    mutedForeground: '#747a80',

    // Accent highlights (badges, selected items, focus rings)
    accent: '#fbe4dc',
    accentForeground: '#a74730',

    // Destructive actions (delete, error states)
    destructive: '#c94f46',
    destructiveForeground: '#ffffff',

    // Borders and input outlines
    border: '#e1ddd5',
    input: '#e1ddd5',
  },
  dark: {
    text: '#f5f2ec',
    tint: '#ff8a6c',
    background: '#171b20',
    foreground: '#f5f2ec',
    card: '#22272d',
    cardForeground: '#f5f2ec',
    primary: '#f07a5d',
    primaryForeground: '#211915',
    secondary: '#30363c',
    secondaryForeground: '#f5f2ec',
    muted: '#2b3036',
    mutedForeground: '#a9adb1',
    accent: '#4a302b',
    accentForeground: '#ffb6a1',
    destructive: '#ee766a',
    destructiveForeground: '#1a1615',
    border: '#3a4148',
    input: '#3a4148',
  },

  // Border radius (in px). Sync from the sibling web artifact's --radius
  // CSS variable. This value applies to cards, buttons, inputs, and modals.
  radius: 18,
};

export default colors;
