/**
 * Every external input that RCAEval scoring depends on, pinned to one version:
 * the revision of RCAEval's dataset on Hugging Face and the size and SHA-256 of
 * each RE2 file that this package downloads from it. `evaluator/uv.lock` pins
 * the RCAEval release whose evaluator scores predictions. A change to any of
 * them can change every score, so change them together with the expected
 * results in the README.
 *
 * The dataset names each case's directory after the case's answer, so only
 * the dataset and scoring entries import this module.
 *
 * @module
 */
import files from "./pinned-files.json" with { type: "json" };

/** RCAEval's dataset on Hugging Face. */
export const hfDataset = "phamquiluan/RCAEval";

/** The revision of the dataset that this package downloads. */
export const hfRevision = "8b6c06a7a15bcecdbf70b611a13b789c5925dc17";

/** The URL that a file's path in the dataset follows to download it at the pinned revision. */
export const hfBaseUrl = `https://huggingface.co/datasets/${hfDataset}/resolve/${hfRevision}`;

/** The size of a file's contents and their SHA-256 in lowercase hex. */
export type FileDigest = {
  readonly bytes: number;
  readonly sha256: string;
};

/**
 * The digest of each RE2 file by its path in the dataset, such as
 * `re2ob_checkoutservice_cpu_1/metrics.parquet`, which
 * `pnpm --filter @evorca/rcaeval pin-files` writes to `pinned-files.json`.
 */
export const pinnedFiles: Readonly<Record<string, FileDigest>> = files;

/** The pins as one record, for a report that names the data behind its scores. */
export const pinnedInputs = { dataset: hfDataset, revision: hfRevision };
