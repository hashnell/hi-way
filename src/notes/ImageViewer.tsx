// A note's pictures at full size.

import { type KeyboardEvent, useState } from "react";
import { Icon } from "../components/Icon";
import { Modal } from "../dialogs/Modal";
import { cls } from "../lib/util";
import { openModal, toast } from "../state/ui";
import { canvasBlob, drawn, forgetFullImages, loadImage, useImage } from "./images";
import type { NoteImage } from "./model";

async function copyImage(id: string) {
  // the clipboard takes PNG only. The conversion goes in as a promise: the browser wants the call
  // to come straight from the click
  const png = (async () => {
    const blob = await loadImage(id);
    if (blob.type === "image/png") return blob;
    const bmp = await createImageBitmap(blob);
    return canvasBlob(drawn(bmp, bmp.width, bmp.height), "image/png");
  })();
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    toast.success("Picture copied");
  } catch (e) {
    toast.error("Could not copy the picture", e);
  }
}

function ImageViewer({ images, start, close }: { images: NoteImage[]; start: number; close: () => void }) {
  const [i, setI] = useState(start);
  const [actual, setActual] = useState(false);
  const image = images[i];
  const { url, failed } = useImage(image.id, "full");
  const go = (by: number) => {
    setI((i + by + images.length) % images.length);
    setActual(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (images.length < 2 || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft") go(-1);
    else if (e.key === "ArrowRight") go(1);
  };
  return (
    <Modal
      title={`Picture${images.length > 1 ? ` ${i + 1} of ${images.length}` : ""} — ${image.w} × ${image.h}`}
      onClose={close}
      width={Math.max(480, Math.min(window.innerWidth - 32, image.w + 34))}
      className="note-view"
      onKeyDown={onKeyDown}
      footer={
        <>
          {images.length > 1 && (
            <span className="note-view__nav">
              <button className="btn" title="Previous (←)" onClick={() => go(-1)}>
                <Icon name="chevronRight" size={13} className="flip" />
              </button>
              <button className="btn" title="Next (→)" onClick={() => go(1)}>
                <Icon name="chevronRight" size={13} />
              </button>
            </span>
          )}
          <button className="btn" disabled={!url} onClick={() => void copyImage(image.id)}>
            <Icon name="copy" size={13} /> Copy
          </button>
          <button className="btn btn--primary" data-autofocus onClick={close}>
            Close
          </button>
        </>
      }
    >
      {url ? (
        <img
          className={cls("note-view__img", actual && "note-view__img--actual")}
          src={url}
          alt="Picture"
          title={actual ? "Click to fit the window" : "Click for actual size"}
          draggable={false}
          onClick={() => setActual(!actual)}
        />
      ) : failed ? (
        <div className="muted center">This picture is missing.</div>
      ) : (
        <span className="spinner" />
      )}
    </Modal>
  );
}

export function openImageViewer(images: NoteImage[], start: number) {
  openModal(
    (close) => (
      <ImageViewer
        images={images}
        start={start}
        close={() => {
          forgetFullImages();
          close();
        }}
      />
    ),
    forgetFullImages,
  );
}
