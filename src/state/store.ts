import { Storage } from "nsh";

/** JSON values kept on the device under `grepdash.<key>`; a broken or blocked storage reads as nothing. */
export async function load<T>(key: string): Promise<T | null> {
  try {
    const raw = await Storage.getItem(`grepdash.${key}`);
    return raw == null ? null : (JSON.parse(raw) as T);
  } catch {
    return null;
  }
}

export function save(key: string, value: unknown) {
  Storage.setItem(`grepdash.${key}`, JSON.stringify(value)).catch(() => {});
}
