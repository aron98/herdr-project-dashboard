import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Notice } from "./inbox.ts";
import {
  askForNotifications,
  browserNotificationsAvailable,
  notificationPermission,
  showBrowserNotification,
} from "./notify.ts";

const NOTICE: Notice = {
  id: "i_1",
  title: "DASH-41 is ready for your review",
  body: "Show the pulse",
  level: "info",
  href: "/tickets/DASH-41?tab=review",
};

/** A stand-in for the browser's `Notification`, recording what it was asked. */
class FakeNotification {
  static permission: NotificationPermission = "default";
  static answer: NotificationPermission = "granted";
  static asked = 0;
  static shown: FakeNotification[] = [];
  static throwOnShow = false;
  onclick: (() => void) | null = null;
  closed = false;

  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    if (FakeNotification.throwOnShow) throw new TypeError("use a service worker");
    FakeNotification.shown.push(this);
  }

  static async requestPermission(): Promise<NotificationPermission> {
    FakeNotification.asked++;
    FakeNotification.permission = FakeNotification.answer;
    return FakeNotification.answer;
  }

  close(): void {
    this.closed = true;
  }
}

const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, Notification: globals.Notification };
let focused = 0;

/** A page served over `protocol`, in a browser with notifications or without. */
function page(protocol: "http:" | "https:", withNotifications = true): void {
  const win: Record<string, unknown> = {
    location: { protocol },
    focus: () => {
      focused++;
    },
  };
  if (withNotifications) {
    win.Notification = FakeNotification;
    globals.Notification = FakeNotification;
  } else {
    delete globals.Notification;
  }
  globals.window = win;
}

beforeEach(() => {
  FakeNotification.permission = "default";
  FakeNotification.answer = "granted";
  FakeNotification.asked = 0;
  FakeNotification.shown = [];
  FakeNotification.throwOnShow = false;
  focused = 0;
});

afterEach(() => {
  globals.window = saved.window;
  globals.Notification = saved.Notification;
});

describe("over plain HTTP (§3.4: only when served over HTTPS)", () => {
  test("browser notifications are unavailable, even if once allowed", async () => {
    page("http:");
    FakeNotification.permission = "granted";
    expect(browserNotificationsAvailable()).toBe(false);
    expect(notificationPermission()).toBe("unavailable");
    expect(await askForNotifications()).toBe("unavailable");
    expect(FakeNotification.asked).toBe(0);
    showBrowserNotification(NOTICE, () => {});
    expect(FakeNotification.shown).toHaveLength(0);
  });
});

describe("over HTTPS", () => {
  test("a browser without notifications has none", async () => {
    page("https:", false);
    expect(notificationPermission()).toBe("unavailable");
    expect(await askForNotifications()).toBe("unavailable");
  });

  test("asks, and shows a notice only once allowed", async () => {
    page("https:");
    showBrowserNotification(NOTICE, () => {});
    expect(FakeNotification.shown).toHaveLength(0);
    expect(await askForNotifications()).toBe("granted");
    expect(notificationPermission()).toBe("granted");

    const opened: string[] = [];
    showBrowserNotification(NOTICE, (href) => opened.push(href));
    const [shown] = FakeNotification.shown;
    expect(shown?.title).toBe(NOTICE.title);
    expect(shown?.options).toEqual({ tag: "i_1", icon: "/icon.svg", body: "Show the pulse" });
    // Clicking it brings the page forward and opens the item.
    shown?.onclick?.();
    expect(focused).toBe(1);
    expect(opened).toEqual([NOTICE.href]);
    expect(shown?.closed).toBe(true);
  });

  test("a refusal shows nothing", async () => {
    page("https:");
    FakeNotification.answer = "denied";
    expect(await askForNotifications()).toBe("denied");
    showBrowserNotification(NOTICE, () => {});
    expect(FakeNotification.shown).toHaveLength(0);
  });

  test("a browser that allows them only from a service worker doesn't break the page", () => {
    page("https:");
    FakeNotification.permission = "granted";
    FakeNotification.throwOnShow = true;
    expect(() => showBrowserNotification(NOTICE, () => {})).not.toThrow();
  });
});
