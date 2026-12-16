// Electron hands the application menu to every open window each time it is set,
// so a window that must stay without it drops it again after each apply.
export function applyAppMenu<M>(
  menu: M,
  setApplicationMenu: (menu: M) => void,
  afterApply: readonly [() => void, ...(() => void)[]]
): void {
  setApplicationMenu(menu)
  for (const callback of afterApply) callback()
}
