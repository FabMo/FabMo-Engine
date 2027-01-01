/*
 * A small Markdown renderer for the assistant's messages: paragraphs, bold,
 * italic, inline code, code blocks, lists, headings, links and tables.
 *
 * Everything is escaped first; the only HTML that comes out is what this file
 * writes. Links open in a new tab and only http(s) links become links.
 */
(function (root) {
    function escapeHtml(s) {
        return String(s)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function inline(text) {
        var codes = [];
        var s = text.replace(/`([^`\n]+)`/g, function (m, code) {
            codes.push(code);
            return "\u0000" + (codes.length - 1) + "\u0000";
        });
        s = escapeHtml(s);
        s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (m, label, url) {
            return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
        });
        s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
        s = s.replace(/(^|[\s(])\*([^*\s][^*\n]*)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
        // eslint-disable-next-line no-control-regex
        s = s.replace(/\u0000(\d+)\u0000/g, function (m, i) {
            return "<code>" + escapeHtml(codes[Number(i)]) + "</code>";
        });
        return s;
    }

    function cells(line) {
        return line
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map(function (c) {
                return c.trim();
            });
    }

    function render(src) {
        var lines = String(src || "")
            .replace(/\r\n?/g, "\n")
            .split("\n");
        var out = [];
        var i = 0;
        var para = [];

        function flush() {
            if (para.length) {
                out.push("<p>" + inline(para.join("\n")).replace(/\n/g, "<br>") + "</p>");
                para = [];
            }
        }

        while (i < lines.length) {
            var line = lines[i];

            var fence = /^\s*```/.exec(line);
            if (fence) {
                flush();
                var body = [];
                i++;
                while (i < lines.length && !/^\s*```/.test(lines[i])) {
                    body.push(lines[i]);
                    i++;
                }
                i++; // the closing fence, or the end while it is still being typed
                out.push("<pre><code>" + escapeHtml(body.join("\n")) + "</code></pre>");
                continue;
            }

            if (!line.trim()) {
                flush();
                i++;
                continue;
            }

            var heading = /^(#{1,4})\s+(.*)$/.exec(line);
            if (heading) {
                flush();
                var level = Math.min(heading[1].length + 1, 4);
                out.push("<h" + level + ">" + inline(heading[2]) + "</h" + level + ">");
                i++;
                continue;
            }

            if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].indexOf("-") !== -1) {
                flush();
                var head = cells(line);
                i += 2;
                var rows = [];
                while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
                    rows.push(cells(lines[i]));
                    i++;
                }
                out.push(
                    "<table><thead><tr>" +
                        head
                            .map(function (c) {
                                return "<th>" + inline(c) + "</th>";
                            })
                            .join("") +
                        "</tr></thead><tbody>" +
                        rows
                            .map(function (r) {
                                return (
                                    "<tr>" +
                                    r
                                        .map(function (c) {
                                            return "<td>" + inline(c) + "</td>";
                                        })
                                        .join("") +
                                    "</tr>"
                                );
                            })
                            .join("") +
                        "</tbody></table>"
                );
                continue;
            }

            var bullet = /^\s*([-*]|\d+[.)])\s+(.*)$/.exec(line);
            if (bullet) {
                flush();
                var ordered = /\d/.test(bullet[1]);
                var items = [];
                while (i < lines.length) {
                    var b = /^\s*([-*]|\d+[.)])\s+(.*)$/.exec(lines[i]);
                    if (b) {
                        items.push(b[2]);
                    } else if (/^\s{2,}\S/.test(lines[i]) && items.length) {
                        items[items.length - 1] += "\n" + lines[i].trim();
                    } else {
                        break;
                    }
                    i++;
                }
                var tag = ordered ? "ol" : "ul";
                out.push(
                    "<" +
                        tag +
                        ">" +
                        items
                            .map(function (it) {
                                return "<li>" + inline(it).replace(/\n/g, "<br>") + "</li>";
                            })
                            .join("") +
                        "</" +
                        tag +
                        ">"
                );
                continue;
            }

            para.push(line);
            i++;
        }
        flush();
        return out.join("");
    }

    root.renderMarkdown = render;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = { render: render };
    }
})(typeof window !== "undefined" ? window : globalThis);
