// Windows x64, local runtime only. Installation targets still use the separate
// read-only --install validator. Never accept caller-selected identities or ACLs.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <io.h>
#include <fcntl.h>

static PSID trusted[3];
static BYTE systemSid[SECURITY_MAX_SID_SIZE], adminsSid[SECURITY_MAX_SID_SIZE];
static BYTE tokenData[sizeof(TOKEN_USER)+SECURITY_MAX_SID_SIZE];

static int identities(void) {
    HANDLE token;
    DWORD n=sizeof tokenData, s=sizeof systemSid, a=sizeof adminsSid;
    if (!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token)) return 0;
    BOOL ok=GetTokenInformation(token,TokenUser,tokenData,n,&n);
    CloseHandle(token);
    if (!ok || !CreateWellKnownSid(WinLocalSystemSid,NULL,systemSid,&s) ||
        !CreateWellKnownSid(WinBuiltinAdministratorsSid,NULL,adminsSid,&a)) return 0;
    trusted[0]=((TOKEN_USER*)tokenData)->User.Sid;
    trusted[1]=systemSid; trusted[2]=adminsSid;
    return 1;
}
static int allowed(PSID sid) {
    return sid && IsValidSid(sid) &&
        (EqualSid(sid,trusted[0]) || EqualSid(sid,trusted[1]) || EqualSid(sid,trusted[2]));
}
// -1 means unverifiable or untrusted owner. Only 0 permits repair.
static int inspect(HANDLE h,BYTE flags) {
    PSID owner=NULL; PACL acl=NULL; PSECURITY_DESCRIPTOR desc=NULL;
    SECURITY_DESCRIPTOR_CONTROL control; DWORD revision;
    if (GetSecurityInfo(h,SE_FILE_OBJECT,OWNER_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,
                        &owner,NULL,&acl,NULL,&desc)!=ERROR_SUCCESS) return -1;
    int result=-1, full=0;
    if (!allowed(owner) || !GetSecurityDescriptorControl(desc,&control,&revision)) goto end;
    result=0;
    if (!(control&SE_DACL_PROTECTED) || !acl || !IsValidAcl(acl)) goto end;
    for (WORD i=0;i<acl->AceCount;i++) {
        ACCESS_ALLOWED_ACE *ace;
        if (!GetAce(acl,i,(void**)&ace) || ace->Header.AceType!=ACCESS_ALLOWED_ACE_TYPE ||
            !allowed(&ace->SidStart)) goto end;
        if (EqualSid(&ace->SidStart,trusted[0]) && ace->Mask==FILE_ALL_ACCESS &&
            ace->Header.AceFlags==flags) full=1;
    }
    result=full;
end:
    LocalFree(desc);
    return result;
}
static int protect(HANDLE h,BYTE flags) {
    DWORD storage[256];
    PACL acl=(PACL)storage;
    if (!InitializeAcl(acl,sizeof storage,ACL_REVISION)) return 0;
    for (int i=0;i<3;i++)
        if (!AddAccessAllowedAceEx(acl,ACL_REVISION,flags,FILE_ALL_ACCESS,trusted[i])) return 0;
    return SetSecurityInfo(h,SE_FILE_OBJECT,DACL_SECURITY_INFORMATION|PROTECTED_DACL_SECURITY_INFORMATION,
            NULL,NULL,acl,NULL)==ERROR_SUCCESS && inspect(h,flags)==1;
}
static int check(const wchar_t *path,char kind) {
    BOOL dir=kind=='D'||kind=='V';
    if (!dir && kind!='F' && kind!='W') return 0;
    BYTE flags=dir ? CONTAINER_INHERIT_ACE|OBJECT_INHERIT_ACE : 0;
    // Repair and verify through one handle, without traversing a replacement link.
    HANDLE h=CreateFileW(path,READ_CONTROL|FILE_READ_ATTRIBUTES|(kind=='V'?0:WRITE_DAC),
        FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,NULL,OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT|FILE_FLAG_BACKUP_SEMANTICS,NULL);
    if (h==INVALID_HANDLE_VALUE) return kind=='W' && GetLastError()==ERROR_FILE_NOT_FOUND;
    BY_HANDLE_FILE_INFORMATION stat;
    int ok=0;
    if (GetFileInformationByHandle(h,&stat) && !(stat.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT) &&
        (!!(stat.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)==dir) && (dir || stat.nNumberOfLinks==1)) {
        int state=inspect(h,flags);
        ok=state==1 || (state==0 && kind!='V' && protect(h,flags));
    }
    CloseHandle(h);
    return ok;
}
static int processLine(char *line, int n) {
    static wchar_t path[32768];
    if (n<2) return 0;
    int chars=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,line+1,n-1,path,32767);
    if (chars<=0) return 0;
    path[chars]=0;
    return check(path,line[0]);
}
int main(int argc,char **argv) {
    static char line[131072];
    int c,n=0;
    (void)argv;
    if (argc!=1 || !identities() || _setmode(_fileno(stdin),_O_BINARY)==-1) return 1;
    while ((c=getchar())!=EOF) {
        if (c=='\n') {
            if (!processLine(line,n)) goto fail;
            n=0;
        } else {
            if (c==0 || c=='\r' || n>=(int)sizeof line) goto fail;
            line[n++]=(char)c;
        }
    }
    if (ferror(stdin) || (n && !processLine(line,n))) goto fail;
    return 0;
fail:
    fputs("UNSAFE_FILE\n",stderr);
    return 1;
}
