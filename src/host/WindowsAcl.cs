using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Security.AccessControl;
using System.Runtime.InteropServices;
using System.Security.Principal;
[assembly:System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]

// One invocation for a set of HeTu-owned paths. No script engine, no persistent
// "already protected" flag. Recheck real ownership and permissions on each open.
static class WindowsAcl {
    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
    static readonly HashSet<SecurityIdentifier> Trusted = new HashSet<SecurityIdentifier> {
        User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null)
    };
    static FileSystemSecurity Read(string path, bool directory) {
        FileAttributes attrs = File.GetAttributes(path);
        if ((attrs & FileAttributes.ReparsePoint) != 0 ||
            ((attrs & FileAttributes.Directory) != 0) != directory)
            throw new IOException("Unsafe path");
        FileSystemSecurity acl = directory ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
        if (!Trusted.Contains((SecurityIdentifier)acl.GetOwner(typeof(SecurityIdentifier))))
            throw new IOException("Unsafe owner");
        return acl;
    }
    static bool Secure(FileSystemSecurity acl, InheritanceFlags flags) {
        if (!acl.AreAccessRulesProtected) return false;
        bool full = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if (rule.AccessControlType != AccessControlType.Allow || !Trusted.Contains((SecurityIdentifier)rule.IdentityReference))
                return false;
            if (rule.IdentityReference.Equals(User) && rule.FileSystemRights == FileSystemRights.FullControl &&
                rule.InheritanceFlags == flags && rule.PropagationFlags == PropagationFlags.None)
                full = true;
        }
        return full;
    }
    static void Check(string path, bool directory, bool checkOnly) {
        var acl = Read(path, directory);
        var flags = directory ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None;
        if (Secure(acl, flags)) return;
        if (checkOnly) throw new IOException("Unsafe parent directory");
        acl.SetAccessRuleProtection(true, false);
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
            acl.RemoveAccessRuleSpecific(rule);
        foreach (var id in Trusted)
            acl.AddAccessRule(new FileSystemAccessRule(id, FileSystemRights.FullControl, flags, PropagationFlags.None, AccessControlType.Allow));
        if (directory) Directory.SetAccessControl(path, (DirectorySecurity)acl);
        else File.SetAccessControl(path, (FileSecurity)acl);
        if (!Secure(Read(path, directory), flags)) throw new IOException("ACL verification failed");
    }
    // Validate only. Never change the ACL of an installation parent or an
    // existing application selected by the user.
    static void InstallAcl(string path, bool directory) {
        var acl = Read(path, directory);
        const FileSystemRights changes = FileSystemRights.Write | FileSystemRights.Delete |
            FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions |
            FileSystemRights.TakeOwnership;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if (rule.AccessControlType == AccessControlType.Allow &&
                (rule.FileSystemRights & changes) != 0 &&
                !Trusted.Contains((SecurityIdentifier)rule.IdentityReference) &&
                !rule.IdentityReference.Equals(new SecurityIdentifier(WellKnownSidType.CreatorOwnerSid, null)))
                throw new IOException("Shared installation directory");
        }
    }
    static void InstallTarget(string input) {
        if (input.Length < 4 || input[1] != ':' || input[2] != '\\' || input.Substring(2).Contains(":"))
            throw new IOException("Local drive required");
        string target = Path.GetFullPath(input).TrimEnd('\\');
        var drive = new DriveInfo(Path.GetPathRoot(target));
        if (drive.DriveType != DriveType.Fixed || target.Length < 4) throw new IOException("Local drive required");
        DirectoryInfo parent = new DirectoryInfo(target).Parent;
        while (parent != null && !parent.Exists) parent = parent.Parent;
        if (parent == null) throw new IOException("Missing parent");
        for (var part = parent; part != null; part = part.Parent)
            if ((part.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Indirect parent");
        InstallAcl(parent.FullName, true);
        if (!Directory.Exists(target)) return;
        var dirs = new Stack<string>();
        dirs.Push(target);
        while (dirs.Count != 0) {
            string folder = dirs.Pop();
            InstallAcl(folder, true);
            foreach (var file in Directory.EnumerateFiles(folder)) InstallAcl(file, false);
            foreach (var child in Directory.EnumerateDirectories(folder)) dirs.Push(child);
        }
    }
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes {
        public int length;
        public IntPtr descriptor;
        public int inherit;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);

    // The wizard offers a fresh, dedicated container on the selected fixed
    // volume. Do not repair an existing folder or change any inherited ACL.
    static void PrivateInstall(string input, bool create) {
        string target = Path.GetFullPath(input);
        var container = Directory.GetParent(target);
        if (container == null || container.Name != "HeTu-Private" || container.Parent == null ||
            Path.GetFileName(target) != "HeTu" || !String.Equals(input, target, StringComparison.OrdinalIgnoreCase) ||
            input.Length < 4 || input[1] != ':' || input[2] != '\\' || input.Substring(2).Contains(":"))
            throw new IOException("Invalid private installation path");
        var drive = new DriveInfo(Path.GetPathRoot(target));
        if (drive.DriveType != DriveType.Fixed || drive.DriveFormat != "NTFS")
            throw new IOException("Local NTFS drive required");
        if (container.Exists || File.Exists(container.FullName))
            throw new IOException("Choose an unused container");
        var anchor = container.Parent;
        for (var d=anchor; d!=null; d=d.Parent)
            if (!d.Exists || (d.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Indirect parent");
        // A new protected DACL cannot prevent deletion via a parent's
        // DELETE_CHILD right. Nested fixtures must have a private parent.
        if (anchor.Parent != null) InstallAcl(anchor.FullName, true);
        var acl = Read(anchor.FullName, true);
        const FileSystemRights dangerous = FileSystemRights.DeleteSubdirectoriesAndFiles |
            FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
        foreach (FileSystemAccessRule r in acl.GetAccessRules(true,true,typeof(SecurityIdentifier))) {
            if (r.AccessControlType==AccessControlType.Allow &&
                (r.PropagationFlags & PropagationFlags.InheritOnly)==0 &&
                (r.FileSystemRights & dangerous)!=0 && !Trusted.Contains((SecurityIdentifier)r.IdentityReference))
                throw new IOException("Unsafe volume permissions");
        }
        if (!create) return;
        var security = new DirectorySecurity();
        security.SetAccessRuleProtection(true,false);
        var flags = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach(var id in Trusted)
            security.AddAccessRule(new FileSystemAccessRule(id,FileSystemRights.FullControl,flags,
                PropagationFlags.None,AccessControlType.Allow));
        var pinned = GCHandle.Alloc(security.GetSecurityDescriptorBinaryForm(),GCHandleType.Pinned);
        try {
            var sa = new SecurityAttributes {
                length=Marshal.SizeOf(typeof(SecurityAttributes)),descriptor=pinned.AddrOfPinnedObject()
            };
            // Atomic create with protected ACL. Never touch an existing path,
            // including one that appeared after preview.
            if (!CreateDirectoryW(container.FullName,ref sa)) throw new IOException("Cannot create private folder");
        } finally { pinned.Free(); }
        Check(container.FullName,true,true);
        InstallTarget(target);
    }
    static int Main(string[] args) {
        try {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
            if (args.Length == 2 && args[0] == "--install") { InstallTarget(args[1]); return 0; }
            if (args.Length == 2 && (args[0] == "--can-private" || args[0] == "--new-private")) {
                PrivateInstall(args[1],args[0]=="--new-private"); return 0;
            }
            if (args.Length != 0) return 1;
            using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {
                string line;
                while ((line = reader.ReadLine()) != null) {
                    try { Check(line.Substring(1), line[0] == 'D' || line[0] == 'V', line[0] == 'V'); }
                    catch (FileNotFoundException) { if (line[0] != 'W') throw; }
                }
            }
            return 0;
        } catch (Exception ex) { Console.Error.WriteLine("UNSAFE_FILE " + ex.GetType().Name); return 1; }
    }
}
