/**
 * The browser's own notifications (§3.4): used too, besides the in-page
 * toasts, when the page is served over HTTPS and the person allows it.
 * Nothing is sent while no page is open: there is no service worker.
 */
import type { Notice } from "./inbox.ts";

/** Whether this page may offer browser notifications at all. */
export function browserNotificationsAvailable(): boolean {
  return window.location.protocol === "https:" && "Notification" in window;
}

/** The person's answer so far, or `unavailable` (plain HTTP, or a browser without them). */
export function notificationPermission(): NotificationPermission | "unavailable" {
  return browserNotificationsAvailable() ? Notification.permission : "unavailable";
}

/** Asks for permission; must run in a click handler. */
export async function askForNotifications(): Promise<NotificationPermission | "unavailable"> {
  if (!browserNotificationsAvailable()) return "unavailable";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/**
 * Shows a notice as a browser notification, if allowed. Its tag is the
 * item's id, so two open pages show it once. Clicking it brings the page
 * forward and opens the item.
 */
export function showBrowserNotification(notice: Notice, open: (href: string) => void): void {
  if (notificationPermission() !== "granted") return;
  try {
    const options: NotificationOptions = { tag: notice.id, icon: "/icon.svg" };
    if (notice.body !== null) options.body = notice.body;
    const notification = new Notification(notice.title, options);
    notification.onclick = () => {
      window.focus();
      open(notice.href);
      notification.close();
    };
  } catch {
    // Some browsers allow notifications only from a service worker; the toast still shows.
  }
}
