export declare const FOLDER_TRUST_WARNING_PREFIX: {
    /** A scan problem; the daemon appends `: <path>: <reason>`. */
    readonly cannotReview: "Cannot review this folder";
    /** A scan budget (directories, entries, depth, time); the daemon appends ` (<detail>)`. */
    readonly tooLarge: "This folder is too large to review";
    /** A display or launch scan that errored, died or timed out. */
    readonly couldNotReview: "This folder could not be reviewed";
    /** No trust record exists, so no scan was run. */
    readonly notTrusted: "This folder is not trusted";
};
/** The warning that says how many scan problems the summary left out. */
export declare function folderTrustMoreProblemsWarning(count: number): string;
/** True for a warning that is a REASON the review is incomplete (the rest are notes). */
export declare const FOLDER_TRUST_BLOCKING_WARNING: RegExp;
