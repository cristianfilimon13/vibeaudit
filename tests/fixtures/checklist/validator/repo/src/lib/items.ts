// Validator fixture — scanned by Opengrep, never executed.
export const db = {
  item: { findMany: async () => [] as string[] },
};

export function listAllItems() {
  return db.item.findMany();
}
