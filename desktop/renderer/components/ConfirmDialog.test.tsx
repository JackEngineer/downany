import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./ConfirmDialog";

const props = { open: true, title: "清空历史", message: "保留本地文件", onConfirm: vi.fn(), onCancel: vi.fn() };

describe("confirmation keyboard boundaries", () => {
  it("focuses cancel, cycles both ways, cancels with Escape and restores the opener", async () => {
    const user = userEvent.setup();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const cancel = vi.fn();
    const view = render(<ConfirmDialog {...props} onCancel={cancel} />);
    const buttons = screen.getAllByRole("button").filter(button => button !== opener);
    expect(buttons[0]).toHaveFocus();
    await user.tab({ shift: true });
    expect(buttons[1]).toHaveFocus();
    await user.tab();
    expect(buttons[0]).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(cancel).toHaveBeenCalledOnce();
    view.rerender(<ConfirmDialog {...props} open={false} />);
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it("keeps focus inside while busy and prevents dismissal or a repeated confirmation", async () => {
    const user = userEvent.setup();
    const confirm = vi.fn(), cancel = vi.fn();
    const view = render(<ConfirmDialog {...props} onConfirm={confirm} onCancel={cancel} />);
    view.rerender(<ConfirmDialog {...props} busy onConfirm={confirm} onCancel={cancel} />);
    const dialog = screen.getByRole("alertdialog");
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(dialog).toHaveFocus();
    await user.keyboard("{Escape}{Tab}");
    expect(dialog).toHaveFocus();
    await user.click(screen.getByText("正在处理…"));
    fireEvent.click(dialog.parentElement!);
    expect(cancel).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(dialog).toHaveAttribute("aria-busy", "true");
  });
});
