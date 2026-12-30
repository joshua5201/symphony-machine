// Linear signs image sources on each read. Keep the original text for agents
// and ignore only the changing value in a recognized Linear image node.
export function reviewDescription(description: string): string {
  return description.replace(
    // Consume JSON strings as units. Alt text can contain literal markup.
    /<linear-image(?: quality="preview")?>((?:[^"<\n]|"(?:[^"\\\n]|\\.)*")*)<\/linear-image>/g,
    (node, body: string) => {
      let image;
      try {
        image = JSON.parse(body);
      } catch {
        return node;
      }
      const src = image?.attrs?.src;
      if (
        image?.type !== "image" ||
        typeof src !== "string" ||
        !/^https:\/\/uploads\.linear\.app\/[\w./-]+\?/.test(src) ||
        JSON.stringify(image) !== body
      )
        return node;
      const start = src.indexOf("?") + 1;
      const end = src.indexOf("#", start);
      const query = src.slice(start, end < 0 ? undefined : end).split("&");
      const signatures = query.filter((param) =>
        param.startsWith("signature="),
      );
      if (signatures.length !== 1 || !/^signature=[\w.-]+$/.test(signatures[0]))
        return node;
      query[query.indexOf(signatures[0])] = "signature=[rotating]";
      image.attrs.src =
        src.slice(0, start) + query.join("&") + (end < 0 ? "" : src.slice(end));
      return node.replace(body, () => JSON.stringify(image));
    },
  );
}

// Older review jobs stored the signed description in slot 2. Upgrade only
// the comparison key in memory, including when reconnecting to a worker.
export function reviewFingerprint(value: string): string {
  if (!value.startsWith("[") || !value.includes("<linear-image")) return value;
  const fields = JSON.parse(value);
  if (typeof fields[2] !== "string") return value;
  fields[2] = reviewDescription(fields[2]);
  return JSON.stringify(fields);
}
