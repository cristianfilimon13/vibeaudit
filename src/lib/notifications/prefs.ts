export interface NotificationPrefs {
  emailOnRunComplete: boolean;
  emailOnRunFailed: boolean;
  emailOnSourceDisconnected: boolean;
}

export type NotificationPrefsPatch = Partial<NotificationPrefs>;

export const defaultNotificationPrefs: NotificationPrefs = {
  emailOnRunComplete: true,
  emailOnRunFailed: true,
  emailOnSourceDisconnected: true,
};

export interface UserWithNotificationPrefs {
  notificationPrefs?: unknown;
}

const prefKeys = Object.keys(defaultNotificationPrefs) as Array<
  keyof NotificationPrefs
>;

export function getEffectivePrefs(
  user: UserWithNotificationPrefs | null | undefined
): NotificationPrefs {
  return mergePrefs(null, asPatch(user?.notificationPrefs));
}

export function mergePrefs(
  current: unknown,
  patch: NotificationPrefsPatch | null | undefined
): NotificationPrefs {
  return {
    ...defaultNotificationPrefs,
    ...asPatch(current),
    ...asPatch(patch),
  };
}

function asPatch(value: unknown): NotificationPrefsPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const input = value as Record<string, unknown>;
  const patch: NotificationPrefsPatch = {};

  for (const key of prefKeys) {
    if (typeof input[key] === "boolean") {
      patch[key] = input[key];
    }
  }

  return patch;
}
