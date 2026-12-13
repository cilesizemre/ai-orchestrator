import shutil

real_rmtree = shutil.rmtree


def failing_rmtree(path, *args, **kwargs):
    if str(path).endswith('/checkout'):
        raise PermissionError(1, 'Operation not permitted (test fixture)', str(path))
    return real_rmtree(path, *args, **kwargs)


shutil.rmtree = failing_rmtree
