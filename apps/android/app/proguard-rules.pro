# R8 is on for size and speed, not for hiding names: the App log and the saved
# error details print class names, and crash reports stay readable without a
# mapping file.
-dontobfuscate
-keepattributes SourceFile,LineNumberTable
