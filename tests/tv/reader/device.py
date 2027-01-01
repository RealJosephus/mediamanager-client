import re


def read_books(select_button, wait_focus, wait_text, remote, wait_pixel, wait_secret, adb):
    select_button("Books")
    titles = ["EPUB chapters", "ZIP comic", "RAR comic", "Solid 7z comic", "Tar comic", "PDF pages"]
    for index, title in enumerate(titles):
        select_button(title)
        forward = 'DPAD_LEFT' if title == 'ZIP comic' else 'DPAD_RIGHT'
        backward = 'DPAD_RIGHT' if title == 'ZIP comic' else 'DPAD_LEFT'

        def verify(second):
            number = 2 if second else 1
            if title == "EPUB chapters":
                chapter = "second" if second else "first"
                wait_focus("Reading page · .*The " + chapter + " chapter.*")
            else:
                wait_text(f"Page {number} of 2")
                if title == "PDF pages":
                    rgb = (255, 0, 0) if second else (0, 255, 0)
                    wait_focus(r"Reading page · .*The " + ("second" if second else "first") + " PDF page.*")
                else:
                    rgb = (240, 16, 16) if second else (16, 240, 16)
                wait_pixel(f"book-{index}-{number}", rgb)

        if title == "EPUB chapters":
            wait_focus("Reading page · .*The first chapter.*")
            select_button("Page layout · Automatic")
            select_button("Single page")
            select_button("Reading page · .*The first chapter.*", activate=False)
        if title == "ZIP comic":
            select_button("Page layout · Single page")
            select_button("Two pages")
            wait_text("Pages 1–2 of 2")
            wait_pixel("book-rtl-left", (240, 16, 16), point=(0.4, 0.45))
            wait_pixel("book-rtl-right", (16, 240, 16), point=(0.6, 0.45))
            select_button("Page layout · Two pages")
            select_button("Single page")
            select_button("Reading page", activate=False)
        verify(False)
        remote(forward)
        verify(True)
        excerpt = None
        if title == "EPUB chapters":
            remote("DPAD_RIGHT")
            excerpt = wait_focus(r"Reading page · (?!.*The second chapter).*Passage \d+.*")
        if title == "ZIP comic":
            remote(backward)
            verify(False)
            select_button("Table of contents")
            select_button(r"10\.png")
            verify(True)
        if title == "PDF pages":
            remote("DPAD_DOWN")
            wait_focus("Back to books")
            for current, target in [("White", "Sepia"), ("Sepia", "Dark"), ("Dark", "White")]:
                select_button("Paper · " + current)
                wait_text("Paper · " + target)
                wait_text("Page 2 of 2")
            wait_pixel("book-restored-paper", (255, 0, 0))
            select_button("Mark as read")
        remote("BACK")
        wait_focus(title)
        remote("DPAD_CENTER")
        if excerpt:
            wait_focus(re.escape(excerpt))
        else:
            verify(True)
        remote("BACK")
        wait_focus(title)
    select_button("Locked PDF", activate=False)
    wait_focus("Locked PDF")
    for number in [1, 2]:
        remote("DPAD_CENTER")
        wait_secret("PDF password", 0, keyboard_open=True)
        if number == 1:
            adb("shell", "input", "text", "wrong")
            wait_secret("PDF password", 5)
            remote("ENTER")
            wait_text(r"Incorrect password\. Enter the PDF password\.")
            wait_secret("PDF password", 0, keyboard_open=True)
        adb("shell", "input", "text", "reader-fixture")
        wait_secret("PDF password", len("reader-fixture"))
        remote("ENTER")
        wait_text(f"Page {number} of 2")
        if number == 1:
            select_button("Next page")
            wait_text("Page 2 of 2")
        remote("BACK")
        wait_focus("Locked PDF")
    remote("BACK")
