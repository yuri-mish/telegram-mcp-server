/**
 * Очікувана відмова: неправильні дані від користувача, ліміт, «не знайдено», вміст, з яким
 * нічого не вдієш. Користувач бачить той самий текст; у лог іде один рядок warn без стеку.
 * Усе інше (конфігурація, збої сховища чи Telegram, помилки в коді) — звичайний Error, рівень error.
 */
export class ExpectedError extends Error {
  // Без parameter properties: їх не підтримує type stripping у node.
  readonly code: string | undefined;

  constructor(message: string, code?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExpectedError';
    this.code = code;
  }
}

/** Помилки, які вже записала в лог якась withOperation, — щоб зовнішні не дублювали рядок. */
const logged = new WeakSet<object>();

export function markLogged(err: unknown): void {
  if (err !== null && typeof err === 'object') logged.add(err);
}

/**
 * Чи записана вже ця помилка або та, яку вона обгортає (cause): обгортка з новим текстом
 * над уже залогованою відмовою — та сама відмова.
 */
export function isLogged(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    if (logged.has(current)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
