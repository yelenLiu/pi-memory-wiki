"""Convert selected OOXML files and RFC 822 email to text using the standard library."""
from email import policy
from email.parser import BytesParser
from html.parser import HTMLParser
from pathlib import Path
import re
import sys
from xml.etree import ElementTree
from zipfile import ZipFile


class HtmlText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.hidden = False

    def handle_starttag(self, tag, attrs):
        if tag in {"style", "script", "head"}:
            self.hidden = True
        if tag in {"br", "p", "div", "tr", "li"}:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in {"style", "script", "head"}:
            self.hidden = False

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def email_text(path):
    with path.open("rb") as handle:
        message = BytesParser(policy=policy.default).parse(handle)
    body = message.get_body(preferencelist=("plain", "html"))
    if body is None:
        raise ValueError("Email has no supported text body")
    text = body.get_content()
    if body.get_content_type() == "text/html":
        parser = HtmlText()
        parser.feed(text)
        text = "".join(parser.parts)
    headers = "\n".join(f"{key}: {message[key]}" for key in ("From", "To", "Date", "Subject") if message[key])
    return headers + "\n\n" + text


def xml(archive, name):
    entry = archive.getinfo(name)
    if entry.file_size > 32 * 1024 * 1024:
        raise ValueError("OOXML part is too large")
    data = archive.read(entry)
    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        raise ValueError("OOXML entities are unsupported")
    return ElementTree.fromstring(data)


def paragraphs(root):
    return ["".join(node.text or "" for node in part.findall(".//{*}t")) for part in root.iterfind(".//{*}p")]


def spreadsheet(archive):
    names = set(archive.namelist())
    shared = []
    if "xl/sharedStrings.xml" in names:
        shared = ["".join(node.text or "" for node in part.findall(".//{*}t"))
                  for part in xml(archive, "xl/sharedStrings.xml").findall("{*}si")]
    output = []
    for name in ordered(names, r"xl/worksheets/sheet(\d+).xml"):
        output.append(name.rsplit("/", 1)[-1])
        for row in xml(archive, name).iterfind(".//{*}row"):
            values = []
            for cell in row.findall("{*}c"):
                value = cell.findtext("{*}v", "")
                if cell.get("t") == "s" and value:
                    value = shared[int(value)]
                elif cell.get("t") == "inlineStr":
                    value = "".join(token.text or "" for token in cell.findall(".//{*}t"))
                formula = cell.findtext("{*}f", "")
                if formula:
                    value += f" (formula: {formula})"
                values.append(f"{cell.get('r', '')}: {value}")
            output.append("\t".join(values))
    return output


def ordered(names, pattern):
    matches = [(int(match.group(1)), name) for name in names if (match := re.fullmatch(pattern, name))]
    return [name for _, name in sorted(matches)]


def office_text(path):
    with ZipFile(path) as archive:
        if sum(info.file_size for info in archive.infolist()) > 128 * 1024 * 1024:
            raise ValueError("OOXML expanded package is too large")
        if path.suffix.lower() == ".docx":
            return "\n".join(paragraphs(xml(archive, "word/document.xml")))
        if path.suffix.lower() == ".xlsx":
            return "\n".join(spreadsheet(archive))
        slides = ordered(archive.namelist(), r"ppt/slides/slide(\d+).xml")
        return "\n\n".join("\n".join([f"Slide {i}", *paragraphs(xml(archive, name))]) for i, name in enumerate(slides, 1))


if __name__ == "__main__":
    source = Path(sys.argv[1])
    print(email_text(source) if source.suffix.lower() == ".eml" else office_text(source))
