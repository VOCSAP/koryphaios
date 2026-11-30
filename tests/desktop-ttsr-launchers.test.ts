import { describe, expect, test } from "bun:test";
import { MAX_LAUNCHER_SCRIPTS, launcherPayloads } from "../desktop/src/shared/ttsr-launchers";

const reads = (cases: Array<[string, string[]]>): void => {
  for (const [command, scripts] of cases) expect({ command, scripts: launcherPayloads(command) }).toEqual({ command, scripts });
};

describe("launcherPayloads", () => {
  test("a command without a launcher yields nothing, an open quote included", () => {
    reads([
      ["git add -A", []],
      ["echo 'unclosed", []],
      [`echo "cmd /c git push"`, []],
      [`./cmd /c "git push"`, []],
    ]);
  });

  test("cmd: the script follows /c or /k, in any spelling", () => {
    reads([
      [`cmd /c "git push"`, ["git push"]],
      [`CMD.EXE //d //s //K "git push"`, ["git push"]],
      [`cmd /c"git push"`, ["git push"]],
      [`cmd /c git add ." foo"`, [`git add ". foo"`]],
      [`cmd /c "git add -A" x`, [`"git add -A" x`, "git add -A"]],
      [`cmd /c "g^it ^add -A"`, ["git add -A"]],
      [`cmd /c "echo \\"a^b\\""`, [`echo "a^b"`]],
      [`cmd /d`, []],
    ]);
  });

  test("PowerShell: -Command in any abbreviation, or the first plain argument", () => {
    reads([
      [`powershell -c "git push"`, ["git push"]],
      [`pwsh -NoProfile -comm git push -f`, ["git push -f"]],
      [`powershell /c "git push"`, ["git push"]],
      [`powershell git push -f`, ["git push -f"]],
      [`powershell -ExecutionPolicy Bypass "git push"`, ["git push"]],
      [`powershell -x y -c "git push"`, ["y -c git push", "git push"]],
      ["powershell -c 'g`it push'", ["git push"]],
      [`powershell -c "'git push'"`, ["'git push'", "git push"]],
    ]);
  });

  test("PowerShell: an encoded command or a script file is not read", () => {
    reads([
      ["powershell -e ZwBp", []],
      ["powershell -EncodedCommand ZwBp", []],
      [`pwsh -NoProfile -File x.ps1 -c "git push"`, []],
    ]);
  });

  test("the launcher is the command, past shell prefixes and redirections", () => {
    reads([
      [`A=1 sudo cmd /c "git push"`, ["git push"]],
      [`x && (cmd /c "git push") | tee log`, ["git push"]],
      [`cmd /c "git push" >out.txt 2>&1`, ["git push"]],
      [`2>err cmd /c "git push"`, ["git push"]],
    ]);
  });

  test("a quote inside a comment or a heredoc body does not hide the command after it", () => {
    reads([
      [`ls # it's here\ncmd /c "git push"`, ["git push"]],
      [`cat <<'EOF' > f\nit's here\nEOF\ncmd /c "git push"`, ["git push"]],
      [`cat <<-END\n\tcmd /c "git pull"\n\tEND\ncmd /c "git push"`, ["git pull", "git push"]],
    ]);
  });

  test("a launcher inside a launcher is read in the grammar of the outer one", () => {
    reads([
      [`cmd /c "cd x && powershell -c 'git push'"`, ["cd x && powershell -c 'git push'", "'git push'", "git push"]],
      [`powershell -c "cmd /c \\"git push\\""`, [`cmd /c "git push"`, "git push"]],
    ]);
  });

  test("past two levels the command is also read widely", () => {
    const command = `cmd /c cmd /c cmd /c "git push"`;
    const scripts = launcherPayloads(command);
    expect(scripts.slice(0, 2)).toEqual([`cmd /c cmd /c "git push"`, `cmd /c "git push"`]);
    expect(scripts).toHaveLength(3);
    expect(scripts[2]).toMatch(/\n\s*git push$/);
  });

  test("past the script limit the command is also read widely", () => {
    const command = `${`cmd /c "ls" ; `.repeat(MAX_LAUNCHER_SCRIPTS)}cmd /c "git push"`;
    const scripts = launcherPayloads(command);
    expect(scripts).toHaveLength(MAX_LAUNCHER_SCRIPTS + 1);
    expect(scripts.at(-1)).toMatch(/\n\s*git push$/);
  });

  test("a quote left open is also read widely", () => {
    expect(launcherPayloads(`echo $'a\\'b'; cmd /c "git push"`).at(-1)).toMatch(/\n\s*git push$/);
  });

  test("the scan stays linear on hostile input", () => {
    const cap = 256 * 1024;
    for (const unit of [`cmd /c "x" ; `, "cmd /c ", `"`, "<<a\n", "powershell -a ", "(cmd /c ^"]) {
      const command = `cmd ${unit.repeat(Math.ceil(cap / unit.length))}`.slice(0, cap);
      const start = performance.now();
      launcherPayloads(command);
      expect(performance.now() - start, JSON.stringify(unit)).toBeLessThan(500);
    }
  });
});
