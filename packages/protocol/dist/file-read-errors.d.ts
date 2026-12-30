/** Refusals with client-specific wording. Shared with the file reader. */
export declare const FILE_READ_ERRORS: {
    readonly NOT_FOUND: "File not found";
    readonly DIRECTORY: "Cannot read a directory";
    readonly OUTSIDE_PROJECT: "Access denied: file reading is restricted to the project directory";
    readonly ACCESS_DENIED_PREFIX: "Access denied";
};
export type FileReadErrorCode = 'not_found' | 'is_directory' | 'outside_project' | 'access_denied';
/** Also recognises replies from servers predating errorCode. */
export declare function fileReadErrorCode(error: string | null): FileReadErrorCode | undefined;
