function bigintToString(value: bigint | number | string | null | undefined) {
  if (value === null || value === undefined) return null;
  return value.toString();
}

function dateToIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

type SerializableInstallation = {
  installationId?: bigint | number | string | null;
  accountId?: bigint | number | string | null;
  repositoriesSyncedAt?: Date | string | null;
};

export type SerializedGithubInstallation<T extends SerializableInstallation> = Omit<
  T,
  "installationId" | "accountId" | "repositoriesSyncedAt"
> & {
  installationId?: string | null;
  accountId?: string | null;
  /** When the repository list was last read from GitHub; null when it never was. */
  repositoriesSyncedAt: string | null;
};

export function serializeGithubInstallation<T extends SerializableInstallation>(
  installation: T
): SerializedGithubInstallation<T> {
  const serialized = {
    ...installation,
    repositoriesSyncedAt: dateToIso(installation.repositoriesSyncedAt),
  } as SerializedGithubInstallation<T>;

  if ("installationId" in installation) {
    serialized.installationId = bigintToString(installation.installationId);
  }
  if ("accountId" in installation) {
    serialized.accountId = bigintToString(installation.accountId);
  }

  return serialized;
}

export function serializeGithubInstallations<T extends SerializableInstallation>(
  installations: T[]
): SerializedGithubInstallation<T>[] {
  return installations.map(serializeGithubInstallation);
}
