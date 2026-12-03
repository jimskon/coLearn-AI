// Returns the text inside the braces of \command{...}, matching nested braces
// so that code such as "void f() { ... }" stays whole. If the braces never
// balance, everything up to the last } is returned instead. Returns null when
// the command is not on the line.
export function readBracedArg(line, commandName) {
  const prefix = `\\${commandName}{`;
  const at = line.indexOf(prefix);
  if (at === -1) return null;

  const start = at + prefix.length;
  let depth = 1;
  for (let i = start; i < line.length; i += 1) {
    if (line[i] === '{') depth += 1;
    else if (line[i] === '}') {
      depth -= 1;
      if (depth === 0) return line.slice(start, i);
    }
  }

  const close = line.lastIndexOf('}');
  return close >= start ? line.slice(start, close) : null;
}
