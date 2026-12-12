import re


def read_books(select_button, wait_focus, wait_text, remote, wait_pixel, adb):
    select_button("Books")
    titles = ["EPUB chapters", "ZIP comic", "RAR comic", "Solid 7z comic", "Tar comic", "PDF pages"]
    for index, title in enumerate(titles):
        if index:
            remote("DPAD_DOWN")
        wait_focus(title)
        remote("DPAD_CENTER")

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

        verify(False)
        remote("DPAD_RIGHT")
        verify(True)
        excerpt = None
        if title == "EPUB chapters":
            remote("DPAD_RIGHT")
            excerpt = wait_focus(r"Reading page · (?!.*The second chapter).*Passage \d+.*")
        if title == "ZIP comic":
            remote("DPAD_LEFT")
            verify(False)
            remote("DPAD_RIGHT")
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
    remote("DPAD_DOWN")
    wait_focus("Locked PDF")
    for number in [1, 2]:
        remote("DPAD_CENTER")
        wait_focus("PDF password")
        adb("shell", "input", "text", "reader-fixture")
        remote("ENTER")
        wait_text(f"Page {number} of 2")
        if number == 1:
            select_button("Next page")
            wait_text("Page 2 of 2")
        remote("BACK")
        wait_focus("Locked PDF")
    remote("BACK")
